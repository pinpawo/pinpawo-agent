import type { BaseMessage } from '@langchain/core/messages';
import { Command, MessagesValue, ReducedValue, StateSchema } from '@langchain/langgraph';
import { createMiddleware } from 'langchain';
import { z } from 'zod';
import { getAgentMessageDelegationScope, setAgentMessageDelegationScope, type DelegationMessageScope } from '../agent/messages';
import { recordWorkerView } from '../agent/orchestrator/messageViews/workerRecords';
import { isWorkerHistoryNote, selectWorkerHistory, selectWorkerMessages } from '../agent/orchestrator/messageViews';
import { createToolProtocolMiddleware } from '../agent/orchestrator/modelInvocation';
import type { SubagentRunInput } from '../types/subagent';
import { readMessageToolCallIds } from '../utils/messages';
import { summarizeWorkerHistory } from './workerSummary';

const delegationInputSchema = z.object({
  workerInvocation: z.object({
    delegationId: z.string(),
    inputIds: z.array(z.string()),
    includePriorWorkerMessages: z.boolean(),
    priorDeliverableUris: z.array(z.string()),
  }).optional(),
});

// Use the native merge for chunks, replacements and removals. Stamp new child
// writes here so tool errors, attachments and interrupted reviews share one rule.
function workerMessages(scope: DelegationMessageScope, inputs: readonly BaseMessage[]) {
  // Only this invocation's Root input and briefing enter from outside the
  // Worker. They replace any older record with the same ID without its owner.
  const injectedIds = new Set(inputs.map(message => message.id));
  return new ReducedValue(MessagesValue.valueSchema, {
    inputSchema: MessagesValue.inputSchema,
    jsonSchemaExtra: MessagesValue.jsonSchemaExtra,
    reducer(previous, update) {
      const merged = MessagesValue.reducer(previous, update);
      const original = new Map(previous.map(message => [message.id, message]));
      for (const [index, message] of merged.entries()) {
        const prior = original.get(message.id);
        if (prior === message || injectedIds.has(message.id)) continue;
        // A replacement within the checkpoint keeps the original owner.
        const owner = prior ? getAgentMessageDelegationScope(prior) : scope;
        if (!owner) continue;
        // Keep the provider/tool's original instance free of checkpoint metadata.
        const copy: BaseMessage = Object.assign(Object.create(Object.getPrototypeOf(message)), message);
        merged[index] = setAgentMessageDelegationScope(copy, owner);
      }
      return merged;
    },
  });
}

export function readSubagentMessages(state: unknown): BaseMessage[] | null {
  if (typeof state === 'object' && state !== null && 'messages' in state && Array.isArray(state.messages)) {
    return state.messages;
  }
  return null;
}

export function createDelegationContinuation(
  input: SubagentRunInput,
  inputMessageIds: Set<string>,
  fitsModelInput: (messages: BaseMessage[]) => boolean,
) {
  const { continuation, messages } = input;
  if (!continuation) return;

  // Only the model and its context budget use the rendered Root view.
  // The checkpoint and collision checks still own every original call ID.
  const { modelHistory, briefing, scope } = continuation;
  const modelInputWith = (evidence: BaseMessage[]) => [...modelHistory, ...evidence, briefing];
  const inheritedCallIds: string[] = [];
  const rootCallIds = new Set(messages.flatMap(readMessageToolCallIds));
  const canInherit = (evidence: BaseMessage[]) => !evidence.some(message =>
    readMessageToolCallIds(message).some(id => rootCallIds.has(id))) && fitsModelInput(modelInputWith(evidence));

  // Runs once on fresh graph input, never on a tool round or review resume.
  // Keep this hook messages-only so Toolkit reducers don't receive state echoes.
  const history = createMiddleware({
    name: 'WorkerHistory',
    beforeAgent: async (state, runtime) => {
      const evidence = selectWorkerHistory(state.messages, scope);
      if (!evidence.length || canInherit(evidence) || !fitsModelInput(modelInputWith([]))) return;
      if (evidence.length === 1 && isWorkerHistoryNote(evidence[0])) return;
      const summary = await summarizeWorkerHistory(input, evidence, state.messages, canInherit, runtime.signal);
      return { messages: [summary] };
    },
  });
  // The Agent owns their real schemas and reducers. The hook needs only a read view
  // for the current deliverable baseline.
  const readStateSchema = delegationInputSchema.extend(Object.fromEntries(
    Object.keys(input.stateSchema?.fields ?? {}).map(key => [key, z.unknown().optional()]),
  ));
  function readInvocation(state: unknown) {
    return delegationInputSchema.parse(state).workerInvocation;
  }

  const modelInput = createMiddleware({
    name: 'WorkerInvocation',
    stateSchema: readStateSchema,
    wrapModelCall: async (request, handler) => {
      const previous = readInvocation(request.state);
      const allMessages = request.state.messages;
      const resumed = previous?.delegationId === scope.delegationId ? previous : undefined;
      const inputIds = resumed?.inputIds ?? allMessages.flatMap(message => message.id ? [message.id] : []);
      for (const id of inputIds) inputMessageIds.add(id);
      const inherited = allMessages.filter(message => inputMessageIds.has(message.id!));
      inheritedCallIds.splice(0, inheritedCallIds.length, ...inherited.flatMap(readMessageToolCallIds));
      const added = request.messages.filter(message => !inputMessageIds.has(message.id!));
      const { priorEvidence, current } = selectWorkerMessages(inherited, added, scope);
      const invocation = resumed ?? {
        delegationId: scope.delegationId,
        inputIds,
        includePriorWorkerMessages: canInherit(priorEvidence),
        priorDeliverableUris: previous ? continuation.readDeliverableUris(request.state) : [],
      };
      const evidence = invocation.includePriorWorkerMessages ? priorEvidence : [];
      const response = await handler({ ...request, messages: modelInputWith(evidence).concat(current) });
      // LangChain commits the model response and this update together, before
      // running any tool or pausing for its approval.
      return resumed ? response : new Command({ update: { workerInvocation: invocation } });
    },
  });

  return {
    stateSchema: new StateSchema({ ...input.stateSchema?.fields, messages: workerMessages(scope, messages) }),
    history,
    modelInput,
    // Observe only requests that reach the model, after Toolkit redaction,
    // tool-pair filtering and budget handling. Never reopen child state.
    visibleMessages: createMiddleware({
      name: 'WorkerVisibleMessages',
      wrapModelCall: (request, handler) => {
        recordWorkerView({ scope, messages: request.messages });
        return handler(request);
      },
    }),
    toolProtocol: createToolProtocolMiddleware({ reservedToolCallIds: inheritedCallIds }),
    settle(state: unknown) {
      const invocation = readInvocation(state);
      for (const id of invocation?.inputIds ?? []) inputMessageIds.add(id);
      return { priorDeliverableUris: invocation?.priorDeliverableUris ?? [] };
    },
  };
}
