import { belongsToDelegation, getAgentMessageMetadata } from '../agent/messages/metadata';
import { workerMessages } from '../agent/messages/worker';
import { createToolProtocolMiddleware, toolProtocolMiddleware } from '../agent/orchestrator/modelInvocation';
import { readLatestProviderInputTokens, readMessagesTokenUsage } from '../agent/tokenUsage';
import { AIMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import { getInteropZodObjectShape, isInteropZodObject } from '@langchain/core/utils/types';
import { getAgentRuntimeContext } from '../runtime/context';
import {
  composeSystemPrompt,
  createSystemPromptMiddleware,
  resolveSystemPromptSections,
} from '../prompts/systemPrompt';
import { escapeXmlAttribute } from '../prompts/xml';
import { createHash, randomUUID } from 'node:crypto';
import type {
  SubagentPromptSection,
  SubagentResult,
  SubagentRunInput,
  SubagentRuntimeContext,
} from '../types/subagent';
import { createAgent, type AnyAgentMiddleware } from 'langchain';
import { readInvocationOutput, readSubagentGuardStopReason } from './guardStop';
import { Overwrite, START, StateSchema } from '@langchain/langgraph';
import { z } from 'zod';
import { readMessageToolCallIds } from '../utils/messages';
import { emitRuntimeEventToStreamWriter } from '../utils/streamWriterEvents';
import { SUBAGENT_GOVERNING_PROMPT } from './prompts/templates/governing.prompt';
import { createSubagentBudgetMiddleware, fitsWorkerInput } from './budgetMiddleware';
import { initialToolkitState, prepareWorkerMessages, type DeferredWorkerHistory } from './workerHistory';
import {
  subagentRuntimeContextSchema,
} from './runtimeContext';

export { SUBAGENT_BUDGET_HANDOFF_EVENT, SUBAGENT_GUARD_DECISION_EVENT } from './budgetMiddleware';

// Fallback model-call budget when the caller does not pass maxIterations. The
// subagent iteration guard should stop gracefully first; LangGraph recursionLimit
// is a deliberately high last-resort breaker, not a normal control signal.
const DEFAULT_SUBAGENT_MAX_ITERATIONS = 100;
const SUBAGENT_HARD_RECURSION_LIMIT = 10_000;

/**
 * Runtime-event name announcing the per-delegation tool-operation display
 * metadata (`SubagentRunInput.operations`). Root `tools` protocol events only
 * carry `tool_call_id`/`tool_name`; a consumer that joins display metadata
 * from a registry merges this map in so delegation-scoped toolkit operations
 * (which are not in any statically known toolkit) still resolve.
 */
export const SUBAGENT_OPERATIONS_EVENT = 'subagent_operations';
export const SUBAGENT_PROMPT_SECTIONS_EVENT = 'subagent_prompt_sections';

function renderWorkerSection({ id, content }: SubagentPromptSection): string {
  return `<section id="${escapeXmlAttribute(id)}">\n${content}\n</section>`;
}

function ensureSubagentMessageIds(messages: BaseMessage[]) {
  for (const message of messages) {
    if (!message.id) message.id = randomUUID();
  }
}

// Standalone Subagents have no delegation scope to identify their outputs.
function excludeInputMessages(messages: BaseMessage[]) {
  const ids = new Set(messages.map(message => message.id));
  return (message: BaseMessage) => !ids.has(message.id);
}

function writeSubagentRuntimeEvent(name: string, data: unknown) {
  emitRuntimeEventToStreamWriter({ event: 'on_runtime_event', name, data });
}

function assertSubagentStateSchema(
  { stateSchema, delegation }: SubagentRunInput,
  middleware: AnyAgentMiddleware[],
) {
  if (stateSchema === undefined) return;
  if (!StateSchema.isInstance(stateSchema)) {
    throw new Error('Subagent stateSchema must be a native StateSchema');
  }
  const owners = new Map([
    'messages', 'jumpTo', 'structuredResponse', ...Object.getOwnPropertyNames(Object.prototype),
  ].map(field => [field, 'the agent framework']));
  if (delegation) {
    owners.set('type', 'LangChain middleware control actions');
    owners.set('deferredWorkerHistory', 'Worker history');
  }
  for (const item of middleware) {
    const schema = item.stateSchema;
    const fields = StateSchema.isInstance(schema) ? Object.keys(schema.fields)
      : isInteropZodObject(schema) ? Object.keys(getInteropZodObjectShape(schema)) : [];
    for (const field of fields) {
      if (!owners.has(field)) owners.set(field, `middleware "${item.name}"`);
    }
  }
  for (const field of Object.keys(stateSchema.fields)) {
    const owner = owners.get(field);
    if (owner !== undefined) {
      throw new Error(`Subagent state field "${field}" conflicts with ${owner}`);
    }
  }
}

export async function createSubagent(input: SubagentRunInput): Promise<SubagentResult> {
  const maxIterations = input.maxIterations ?? DEFAULT_SUBAGENT_MAX_ITERATIONS;
  ensureSubagentMessageIds(input.messages);
  const parentRuntimeContext = input.runnableConfig?.context;
  // Preparation hints belong to the parent invocation, never to a child override.
  const { hint: _childHint, ...childRuntimeContext } = input.runtimeContext ?? {};
  const runtimeContext: SubagentRuntimeContext = {
    ...parentRuntimeContext,
    ...childRuntimeContext,
    // Common context belongs to the root invocation, never to a child override.
    ...getAgentRuntimeContext(input.runnableConfig),
    modelInputModalities: childRuntimeContext.modelInputModalities ?? ['text'],
  };
  const executionSections = [
    ...input.promptSections,
    { id: 'framework:governing', owner: 'framework', content: SUBAGENT_GOVERNING_PROMPT },
  ];
  const systemPromptSections = resolveSystemPromptSections(runtimeContext, executionSections);
  const systemPrompt = new SystemMessage('');
  const scope = input.delegation?.scope;
  const isCurrentMessage = scope
    ? (message: BaseMessage) => belongsToDelegation(message, scope)
    : excludeInputMessages(input.messages);
  const budget = createSubagentBudgetMiddleware({
    maxIterations,
    invocationId: scope?.delegationId ?? runtimeContext.executionScope?.delegationId
      ?? input.messages.at(-1)?.id ?? randomUUID(),
    contextWindowTokens: input.contextWindowTokens,
    generationReserveTokens: input.generationReserveTokens,
    isCurrentMessage,
  });
  const middleware: AnyAgentMiddleware[] = [
    budget.guard,
    ...(input.middleware ?? []),
    scope ? createToolProtocolMiddleware(input.messages.flatMap(readMessageToolCallIds)) : toolProtocolMiddleware,
    createSystemPromptMiddleware(executionSections, renderWorkerSection),
    budget.counter,
    budget.handoff,
  ];
  assertSubagentStateSchema(input, middleware);

  const agent = createAgent({
    model: input.model,
    tools: input.tools,
    systemPrompt,
    contextSchema: subagentRuntimeContextSchema,
    ...(scope && { checkpointer: true as const }),
    stateSchema: scope ? new StateSchema({
      ...input.stateSchema?.fields, messages: workerMessages(scope),
      deferredWorkerHistory: z.custom<DeferredWorkerHistory>().optional(),
    }) : input.stateSchema,
    middleware,
  });

  writeSubagentRuntimeEvent(SUBAGENT_PROMPT_SECTIONS_EVENT, {
    sections: systemPromptSections.map((section) => ({
      id: section.id,
      owner: section.owner ?? null,
      digest: createHash('sha256').update(section.content, 'utf8').digest('hex'),
    })),
  });
  if (input.operations && Object.keys(input.operations).length > 0) {
    writeSubagentRuntimeEvent(SUBAGENT_OPERATIONS_EVENT, { operations: input.operations });
  }

  // Pass through the parent config so LangGraph retains native events and approval.
  const config = {
    ...input.runnableConfig,
    context: runtimeContext,
    signal: input.signal ?? input.runnableConfig?.signal,
    recursionLimit: SUBAGENT_HARD_RECURSION_LIMIT,
  };

  async function invokeWorker(briefing: BaseMessage) {
    const graph = agent.graph;
    // Keep the parent task's callbacks, runtime and inherited checkpointer.
    const at = (checkpoint_id: string) => ({ ...config, configurable: { ...config.configurable, checkpoint_id } });
    const { values, config: saved } = await graph.getState(config);
    const id = saved.configurable?.checkpoint_id;
    const previous: BaseMessage[] = values.messages ?? [];
    // An approval resumes the existing branch, including Toolkit writes and counters.
    if (id && previous.some(message => message.id === briefing.id)) return graph.invoke(null, config);

    // Follow only gaps. A successful summary or a complete view ends the chain.
    let source = values;
    const records = [...(source.deferredWorkerHistory?.messages ?? []), ...previous];
    while (source.deferredWorkerHistory?.retryFrom) {
      const { retryFrom } = source.deferredWorkerHistory;
      source = (await graph.getState(at(retryFrom))).values;
      if (!source.messages) throw new Error(`Missing Worker history checkpoint ${retryFrom}`);
      records.unshift(...(source.deferredWorkerHistory?.messages ?? []), ...source.messages);
    }
    const { messages, deferred, retry } = await prepareWorkerMessages(input, records, history =>
      fitsWorkerInput([
        composeSystemPrompt(systemPrompt, runtimeContext, executionSections, renderWorkerSection), ...history,
      ], input.tools, input));
    const fresh = {
      ...initialToolkitState(id ? input.stateSchema : undefined),
      runModelCallCount: 0, messages: new Overwrite(messages),
      deferredWorkerHistory: { messages: deferred, retryFrom: retry ? id : undefined },
    };
    if (!id) return graph.invoke(fresh, config);
    const branch = await graph.updateState(at(id), fresh, START);
    return graph.invoke(null, at(branch.configurable?.checkpoint_id));
  }
  const result = input.delegation
    ? await invokeWorker(input.delegation.briefing)
    : await agent.invoke({ messages: input.messages }, config);
  const latestMessages: BaseMessage[] = result.messages ?? input.messages;
  ensureSubagentMessageIds(latestMessages);
  const invocationMessages = latestMessages.filter(isCurrentMessage);
  // The summary is input to this Worker, but its cost belongs to this delegation.
  const deferred: BaseMessage[] = scope ? result.deferredWorkerHistory?.messages ?? [] : [];
  const tokenUsage = readMessagesTokenUsage([...deferred.filter(isCurrentMessage), ...invocationMessages]);
  const firstResponse = invocationMessages.find(message => AIMessage.isInstance(message)
    && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget');
  const initialInputTokens = firstResponse ? readLatestProviderInputTokens([firstResponse]) : null;
  const tail = invocationMessages.at(-1);
  const stopReason = tail && readSubagentGuardStopReason(tail);
  return {
    state: result,
    messages: latestMessages, tokenUsage,
    ...(initialInputTokens !== null ? { initialInputTokens } : {}),
    ...(stopReason && { stopReason }),
    output: readInvocationOutput(tail),
  };
}
