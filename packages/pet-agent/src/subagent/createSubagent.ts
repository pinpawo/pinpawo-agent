import { belongsToDelegation, getAgentMessageMetadata } from '../agent/messages/metadata';
import { workerMessages } from '../agent/messages/worker';
import { toolProtocolMiddleware } from '../agent/orchestrator/modelInvocation';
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
import { StateSchema } from '@langchain/langgraph';
import { emitRuntimeEventToStreamWriter } from '../utils/streamWriterEvents';
import { SUBAGENT_GOVERNING_PROMPT } from './prompts/templates/governing.prompt';
import { createSubagentBudgetMiddleware, fitsWorkerInput } from './budgetMiddleware';
import { createWorkerHistory } from './workerHistory';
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
  if (delegation) owners.set('type', 'LangChain middleware control actions');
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
  const injectedIds = new Set(input.messages.map(message => message.id));
  const isCurrentMessage = scope
    ? (message: BaseMessage) => belongsToDelegation(message, scope)
    : (message: BaseMessage) => !injectedIds.has(message.id);
  const budget = createSubagentBudgetMiddleware({
    maxIterations,
    invocationId: scope?.delegationId ?? runtimeContext.executionScope?.delegationId
      ?? input.messages.at(-1)?.id ?? randomUUID(),
    contextWindowTokens: input.contextWindowTokens,
    generationReserveTokens: input.generationReserveTokens,
    isCurrentMessage,
  });
  const history = createWorkerHistory(input, messages =>
    fitsWorkerInput([
      composeSystemPrompt(systemPrompt, runtimeContext, executionSections, renderWorkerSection), ...messages,
    ], input.tools, input));
  const middleware: AnyAgentMiddleware[] = [
    ...(history ? [history] : []),
    budget.guard,
    ...(input.middleware ?? []),
    toolProtocolMiddleware,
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
      ...input.stateSchema?.fields, messages: workerMessages(scope, injectedIds),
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
  const agentInput = { messages: input.messages };
  // The ReactAgent convenience invocation merges saved Toolkit fields into new graph input.
  // A stopped Worker can skip afterAgent. LangGraph applies fresh input only on
  // a new delegation, so an approval resume keeps its existing call count.
  const result = scope
    ? await agent.graph.invoke({ ...agentInput, runModelCallCount: 0 }, config)
    : await agent.invoke(agentInput, config);
  const latestMessages: BaseMessage[] = result.messages ?? input.messages;
  ensureSubagentMessageIds(latestMessages);
  const invocationMessages = latestMessages.filter(isCurrentMessage);
  // The summary is input to this Worker, but its cost belongs to this delegation.
  const tokenUsage = readMessagesTokenUsage(invocationMessages);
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
