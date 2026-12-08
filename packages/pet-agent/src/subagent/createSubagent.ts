import { getAgentMessageMetadata } from '../agent/messages/metadata';
import { readLatestProviderInputTokens, readMessagesTokenUsage } from '../agent/tokenUsage';
import { AIMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import { getInteropZodObjectShape, isInteropZodObject } from '@langchain/core/utils/types';
import { getAgentRuntimeContext } from '../runtime/context';
import {
  composeSystemPrompt,
  createSystemPromptMiddleware,
  resolveSystemPromptSections,
  validateSystemPromptSections,
} from '../prompts/systemPrompt';
import { createHash, randomUUID } from 'node:crypto';
import type {
  SubagentInputState,
  SubagentResult,
  SubagentRunInput,
  SubagentRuntimeContext,
} from '../types/subagent';
import { createAgent, createMiddleware, type AnyAgentMiddleware } from 'langchain';
import { readSubagentGuardStopReason } from './guardStop';
import { StateSchema, type AnyStateSchema } from '@langchain/langgraph';
import { readReviewStopDecision } from '../agent/orchestrator/interrupt/reviewStop';
import { createToolProtocolMiddleware } from '../agent/orchestrator/modelInvocation';
import { emitRuntimeEventToStreamWriter } from '../utils/streamWriterEvents';
import { SUBAGENT_GOVERNING_PROMPT } from './prompts/templates/governing.prompt';
import { createSubagentBudgetMiddleware, fitsContinuedHistory } from './budgetMiddleware';
import { messageHasToolCalls, readMessageToolCallIds } from '../utils/messages';
import { delegationInputSchema, workerCheckpointConfig } from './continuation';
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

function readResultMessages(result: unknown): BaseMessage[] | null {
  if (
    typeof result === 'object'
    && result !== null
    && 'messages' in result
    && Array.isArray((result as { messages?: unknown }).messages)
  ) {
    return (result as { messages: BaseMessage[] }).messages;
  }
  return null;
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
) {
  if (stateSchema === undefined) return;
  if (!StateSchema.isInstance(stateSchema)) {
    throw new Error('Subagent stateSchema must be a native StateSchema');
  }
  const owners = new Map([
    'messages', 'jumpTo', 'structuredResponse', ...Object.getOwnPropertyNames(Object.prototype),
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
  const frameworkSections = [
    { id: 'framework:governing', owner: 'framework', content: SUBAGENT_GOVERNING_PROMPT },
  ];
  const systemPromptSections = [
    ...frameworkSections,
    ...resolveSystemPromptSections(runtimeContext, inputState.promptSections),
  ];
  validateSystemPromptSections(systemPromptSections);
  const systemPrompt = composeSystemPrompt(new SystemMessage(''), {}, frameworkSections);
  const inputMessageIds = new Set(inputState.messages.map((message) => message.id!));
  const budget = createSubagentBudgetMiddleware({
    maxIterations,
    invocationId: runtimeContext.executionScope?.delegationId ?? inputState.messages.at(-1)?.id ?? randomUUID(),
    contextWindowTokens: inputState.contextWindowTokens,
    generationReserveTokens: inputState.generationReserveTokens,
    inputMessageIds,
  });
  const continuation = input.continuation;
  const inheritedCallIds: string[] = [];
  const middleware: AnyAgentMiddleware[] = [
    budget.guard,
    ...(input.middleware ?? []),
    ...(continuation ? [createToolProtocolMiddleware({ reservedToolCallIds: inheritedCallIds })] : []),
    createSystemPromptMiddleware(inputState.promptSections),
    budget.counter,
    budget.handoff,
  ];
  const publicMessageIds = new Set(inputMessageIds);
  const [briefing] = inputState.messages.slice(-1);
  const publicMessages = inputState.messages.slice(0, -1);
  let includePriorWorkerMessages = true;
  const isPrivate = (message: BaseMessage) => !publicMessageIds.has(message.id!);
  const isPriorEvidence = (message: BaseMessage) => inputMessageIds.has(message.id!)
    && isPrivate(message) && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget';
  if (continuation) {
    middleware.unshift(createMiddleware({
      name: 'WorkerInvocation',
      stateSchema: delegationInputSchema,
      // Keep the current Root call/result pairs in canonical order at the model boundary.
      wrapModelCall: (request, handler) => handler({
        ...request,
        messages: [
          ...publicMessages,
          ...(includePriorWorkerMessages ? request.messages.filter(isPriorEvidence) : []),
          ...(briefing ? [briefing] : []),
          ...request.messages.filter(message => isPrivate(message) && !inputMessageIds.has(message.id!)),
        ],
      }),
    }));
  }
  assertSubagentStateSchema(input.stateSchema, middleware);

  const agent = createAgent({
    model: input.model,
    tools: input.tools,
    systemPrompt,
    contextSchema: subagentRuntimeContextSchema,
    ...(continuation && { checkpointer: true as const }),
    ...(input.stateSchema ? { stateSchema: input.stateSchema } : {}),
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
  let config = {
    ...input.runnableConfig,
    context: runtimeContext,
    signal: input.signal ?? input.runnableConfig?.signal,
    recursionLimit: SUBAGENT_HARD_RECURSION_LIMIT,
  };
  let workerInvocation: ReturnType<typeof delegationInputSchema.parse>['workerInvocation'];
  let workerContextId: string | undefined;
  if (continuation) {
    const parentConfig = config;
    const readWorker = async (contextId: string) => {
      const childConfig = workerCheckpointConfig(parentConfig, contextId);
      const snapshot = await agent.graph.getState(childConfig);
      return { contextId, config: childConfig, snapshot, invocation: delegationInputSchema.parse(snapshot.values).workerInvocation };
    };
    // Prefer a started invocation, including one already paused on a fork.
    let worker = await readWorker(continuation.delegationId);
    if (worker.invocation && worker.invocation.delegationId !== continuation.delegationId) {
      throw new Error('The Worker checkpoint belongs to a different delegation.');
    }
    if (!worker.invocation && continuation.workerContextId && continuation.workerContextId !== continuation.delegationId) {
      const prior = await readWorker(continuation.workerContextId);
      // A fresh continuation must belong to the current Root branch and still have
      // the same execution scope. A paused invocation keeps its original namespace.
      if (prior.invocation?.delegationId === continuation.delegationId
        || (prior.invocation?.key === continuation.key && prior.snapshot.next.length === 0
          && prior.invocation.delegationId === continuation.precedingDelegationId)) {
        worker = prior;
      }
    }
    workerContextId = worker.contextId;
    config = worker.config;
    const { snapshot, invocation: previous } = worker;
    const savedMessages = readResultMessages(snapshot.values) ?? [];
    if (previous?.delegationId === continuation.delegationId) {
      // A rebuilt tool invocation uses the input and delivery baselines from before approval.
      workerInvocation = previous;
    } else {
      for (const id of previous?.publicIds ?? []) publicMessageIds.add(id);
      for (const message of savedMessages) if (message.id) inputMessageIds.add(message.id);
      const priorEvidence = savedMessages.filter(isPriorEvidence);
      const publicCallIds = new Set(inputState.messages.flatMap(readMessageToolCallIds));
      const canReuse = !priorEvidence.some(message => readMessageToolCallIds(message).some(id => publicCallIds.has(id)))
        && fitsContinuedHistory([
          composeSystemPrompt(systemPrompt, runtimeContext, inputState.promptSections),
          ...inputState.messages, ...priorEvidence,
        ], input.tools, inputState);
      workerInvocation = {
        delegationId: continuation.delegationId,
        key: continuation.key,
        inputIds: [...inputMessageIds],
        publicIds: [...publicMessageIds],
        includePriorWorkerMessages: canReuse,
        priorDeliverableUris: previous ? continuation.readDeliverableUris(snapshot.values) : [],
      };
    }
    for (const id of workerInvocation.inputIds) inputMessageIds.add(id);
    for (const id of workerInvocation.publicIds) publicMessageIds.add(id);
    includePriorWorkerMessages = workerInvocation.includePriorWorkerMessages;
    inheritedCallIds.push(...savedMessages.filter(message => inputMessageIds.has(message.id!)).flatMap(readMessageToolCallIds));
  }
  const agentInput = { messages: inputState.messages, ...(workerInvocation && { workerInvocation }) };
  // The ReactAgent convenience invocation merges saved Toolkit fields into new graph input.
  const result = continuation ? await agent.graph.invoke(agentInput, config) : await agent.invoke(agentInput, config);
  const latestMessages = readResultMessages(result) ?? inputState.messages;
  ensureSubagentMessageIds(latestMessages);
  const invocationMessages = latestMessages.filter(message => !inputMessageIds.has(message.id!));
  const tokenUsage = readMessagesTokenUsage(invocationMessages);
  const firstResponse = invocationMessages.find(message => AIMessage.isInstance(message)
    && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget');
  const initialInputTokens = firstResponse ? readLatestProviderInputTokens([firstResponse]) : null;
  const reviewDecision = readReviewStopDecision(invocationMessages.at(-1));
  return {
    state: result,
    messages: latestMessages, tokenUsage,
    ...(workerContextId && workerInvocation && {
      continuation: { workerContextId, priorDeliverableUris: workerInvocation.priorDeliverableUris },
    }),
    ...(initialInputTokens !== null ? { initialInputTokens } : {}),
    output: reviewDecision ? null : readInvocationOutput(invocationMessages),
    ...(reviewDecision ? { reviewDecision } : {}),
  };
}
