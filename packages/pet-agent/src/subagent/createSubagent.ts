import { getAgentMessageDelegationId, getAgentMessageMetadata } from '../agent/messages/metadata';
import { isWorkerHistoryNote } from '../agent/orchestrator/messageViews';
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
  SubagentInputState,
  SubagentPromptSection,
  SubagentResult,
  SubagentRunInput,
  SubagentRuntimeContext,
} from '../types/subagent';
import { createAgent, type AnyAgentMiddleware } from 'langchain';
import { readSubagentGuardStopReason } from './guardStop';
import { StateSchema, type AnyStateSchema } from '@langchain/langgraph';
import { readReviewStopDecision } from '../agent/orchestrator/interrupt/reviewStop';
import { emitRuntimeEventToStreamWriter } from '../utils/streamWriterEvents';
import { SUBAGENT_GOVERNING_PROMPT } from './prompts/templates/governing.prompt';
import { createSubagentBudgetMiddleware, fitsContinuedHistory } from './budgetMiddleware';
import { messageHasToolCalls } from '../utils/messages';
import { createDelegationContinuation, readSubagentMessages } from './continuation';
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

function readInvocationOutput(messages: BaseMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message._getType() !== 'ai') continue;
    if (readSubagentGuardStopReason(message)) continue;
    if (messageHasToolCalls(message)) continue;
    const text = message.text;
    if (!text.trim()) continue;
    return text;
  }
  return null;
}

function writeSubagentRuntimeEvent(name: string, data: unknown) {
  emitRuntimeEventToStreamWriter({ event: 'on_runtime_event', name, data });
}

function assertSubagentStateSchema(
  stateSchema: AnyStateSchema | undefined,
  middleware: AnyAgentMiddleware[],
  reservedFields: readonly string[] = [],
) {
  if (stateSchema === undefined) return;
  if (!StateSchema.isInstance(stateSchema)) {
    throw new Error('Subagent stateSchema must be a native StateSchema');
  }
  const owners = new Map([
    'messages', 'jumpTo', 'structuredResponse', ...reservedFields, ...Object.getOwnPropertyNames(Object.prototype),
  ].map(field => [field, 'the agent framework']));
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
  // Stable IDs distinguish this invocation's output and usage from its input.
  ensureSubagentMessageIds(input.messages);
  const inputState: SubagentInputState = {
    promptSections: input.promptSections,
    operations: input.operations,
    messages: input.messages,
    maxIterations: input.maxIterations,
    contextWindowTokens: input.contextWindowTokens,
    generationReserveTokens: input.generationReserveTokens,
  };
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
    ...inputState.promptSections,
    { id: 'framework:governing', owner: 'framework', content: SUBAGENT_GOVERNING_PROMPT },
  ];
  const systemPromptSections = resolveSystemPromptSections(runtimeContext, executionSections);
  const systemPrompt = new SystemMessage('');
  const inputMessageIds = new Set(inputState.messages.map((message) => message.id!));
  const budget = createSubagentBudgetMiddleware({
    maxIterations,
    invocationId: runtimeContext.executionScope?.delegationId ?? inputState.messages.at(-1)?.id ?? randomUUID(),
    contextWindowTokens: inputState.contextWindowTokens,
    generationReserveTokens: inputState.generationReserveTokens,
    inputMessageIds,
  });
  const continuation = createDelegationContinuation(input, inputMessageIds, messages =>
    fitsContinuedHistory([
      composeSystemPrompt(systemPrompt, runtimeContext, executionSections, renderWorkerSection), ...messages,
    ], input.tools, inputState));
  const middleware: AnyAgentMiddleware[] = [
    budget.guard,
    ...(input.middleware ?? []),
    ...(continuation ? [continuation.toolProtocol] : []),
    createSystemPromptMiddleware(executionSections, renderWorkerSection),
    budget.counter,
    budget.handoff,
  ];
  assertSubagentStateSchema(input.stateSchema, middleware, continuation ? ['workerInvocation'] : []);
  if (continuation) middleware.unshift(continuation.history, continuation.modelInput);

  const agent = createAgent({
    model: input.model,
    tools: input.tools,
    systemPrompt,
    contextSchema: subagentRuntimeContextSchema,
    ...(continuation && { checkpointer: true as const }),
    stateSchema: continuation?.stateSchema ?? input.stateSchema,
    ...(middleware.length > 0 ? { middleware } : {}),
  });

  writeSubagentRuntimeEvent(SUBAGENT_PROMPT_SECTIONS_EVENT, {
    sections: systemPromptSections.map((section) => ({
      id: section.id,
      owner: section.owner ?? null,
      digest: createHash('sha256').update(section.content, 'utf8').digest('hex'),
    })),
  });
  if (inputState.operations && Object.keys(inputState.operations).length > 0) {
    writeSubagentRuntimeEvent(SUBAGENT_OPERATIONS_EVENT, { operations: inputState.operations });
  }

  // Pass through the parent config so LangGraph retains native events and approval.
  const config = {
    ...input.runnableConfig,
    context: runtimeContext,
    signal: input.signal ?? input.runnableConfig?.signal,
    recursionLimit: SUBAGENT_HARD_RECURSION_LIMIT,
  };
  const agentInput = { messages: inputState.messages };
  // The ReactAgent convenience invocation merges saved Toolkit fields into new graph input.
  // A stopped Worker can skip afterAgent. LangGraph applies fresh input only on
  // a new delegation, so an approval resume keeps its existing call count.
  const result = continuation
    ? await agent.graph.invoke({ ...agentInput, runModelCallCount: 0 }, config)
    : await agent.invoke(agentInput, config);
  const settlement = continuation?.settle(result);
  const latestMessages = readSubagentMessages(result) ?? inputState.messages;
  ensureSubagentMessageIds(latestMessages);
  const invocationMessages = latestMessages.filter(message => !inputMessageIds.has(message.id!));
  // The summary is input to this Worker, but its cost belongs to this delegation.
  const tokenUsage = readMessagesTokenUsage(latestMessages.filter(message => !inputMessageIds.has(message.id!)
    || (isWorkerHistoryNote(message) && getAgentMessageDelegationId(message) === input.continuation?.scope.delegationId)));
  const firstResponse = invocationMessages.find(message => AIMessage.isInstance(message)
    && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget');
  const initialInputTokens = firstResponse ? readLatestProviderInputTokens([firstResponse]) : null;
  const reviewDecision = readReviewStopDecision(invocationMessages.at(-1));
  return {
    state: result,
    messages: latestMessages, tokenUsage,
    ...(settlement && { continuation: settlement }),
    ...(initialInputTokens !== null ? { initialInputTokens } : {}),
    output: reviewDecision ? null : readInvocationOutput(invocationMessages),
    ...(reviewDecision ? { reviewDecision } : {}),
  };
}
