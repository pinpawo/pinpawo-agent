import type { BaseMessage } from '@langchain/core/messages';
import { createMiddleware } from 'langchain';
import { z } from 'zod';
import { getAgentMessageMetadata } from '../agent/messages/metadata';
import { createToolProtocolMiddleware } from '../agent/orchestrator/modelInvocation';
import type { SubagentRunInput } from '../types/subagent';
import { readMessageToolCallIds } from '../utils/messages';

const delegationInputSchema = z.object({
  workerInvocation: z.object({
    delegationId: z.string(),
    key: z.string(),
    inputIds: z.array(z.string()),
    publicIds: z.array(z.string()),
    includePriorWorkerMessages: z.boolean(),
    priorDeliverableUris: z.array(z.string()),
  }).optional(),
});

export function readSubagentMessages(state: unknown): BaseMessage[] | null {
  if (typeof state === 'object' && state !== null && 'messages' in state && Array.isArray(state.messages)) {
    return state.messages;
  }
  return null;
}

type ReadDelegationState = (initialDelegationId: string) => Promise<{
  state: Readonly<Record<string, unknown>>;
  settled: boolean;
}>;

async function selectDelegationState(
  readState: ReadDelegationState,
  continuation: NonNullable<SubagentRunInput['continuation']>,
) {
  const { delegationId, initialDelegationId, precedingDelegationId, key } = continuation;
  const readDelegation = async (id: string) => {
    const { state, settled } = await readState(id);
    const invocation = delegationInputSchema.parse(state).workerInvocation;
    return { initialDelegationId: id, state, settled, invocation };
  };

  // Prefer an invocation already started on this branch.
  const current = await readDelegation(delegationId);
  if (current.invocation) {
    if (current.invocation.delegationId !== delegationId) {
      throw new Error('The Subagent state belongs to a different delegation.');
    }
    return current;
  }
  if (!initialDelegationId || initialDelegationId === delegationId) return current;
  const prior = await readDelegation(initialDelegationId);
  // Resume the same paused invocation. A new invocation can only reuse the settled predecessor on this branch.
  if (prior.invocation?.delegationId === delegationId
    || (prior.invocation?.key === key && prior.settled
      && prior.invocation.delegationId === precedingDelegationId)) return prior;
  return current;
}

export function createDelegationContinuation(
  input: SubagentRunInput,
  inputMessageIds: Set<string>,
  fitsModelInput: (messages: BaseMessage[]) => boolean,
) {
  const { continuation, messages } = input;
  if (!continuation) return;

  const publicMessageIds = new Set(inputMessageIds);
  const briefing = messages.at(-1);
  const publicMessages = messages.slice(0, -1);
  const inheritedCallIds: string[] = [];
  let includePriorWorkerMessages = true;
  const isPrivate = (message: BaseMessage) => !publicMessageIds.has(message.id!);
  const isPriorEvidence = (message: BaseMessage) => inputMessageIds.has(message.id!)
    && isPrivate(message) && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget';

  const modelInput = createMiddleware({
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
  });

  return {
    modelInput,
    toolProtocol: createToolProtocolMiddleware({ reservedToolCallIds: inheritedCallIds }),
    async prepare(readState: ReadDelegationState) {
      const { state, initialDelegationId, invocation: previous } = await selectDelegationState(readState, continuation);
      const savedMessages = readSubagentMessages(state) ?? [];
      let workerInvocation: NonNullable<typeof previous>;
      if (previous?.delegationId === continuation.delegationId) {
        // Restore the same input and delivery baselines after approval.
        workerInvocation = previous;
        for (const id of previous.inputIds) inputMessageIds.add(id);
        for (const id of previous.publicIds) publicMessageIds.add(id);
      } else {
        for (const id of previous?.publicIds ?? []) publicMessageIds.add(id);
        for (const message of savedMessages) if (message.id) inputMessageIds.add(message.id);
        const priorEvidence = savedMessages.filter(isPriorEvidence);
        const publicCallIds = new Set(messages.flatMap(readMessageToolCallIds));
        const hasCallIdCollision = priorEvidence.some(message =>
          readMessageToolCallIds(message).some(id => publicCallIds.has(id)));
        workerInvocation = {
          delegationId: continuation.delegationId,
          key: continuation.key,
          inputIds: [...inputMessageIds],
          publicIds: [...publicMessageIds],
          includePriorWorkerMessages: !hasCallIdCollision && fitsModelInput([...messages, ...priorEvidence]),
          priorDeliverableUris: previous ? continuation.readDeliverableUris(state) : [],
        };
      }
      includePriorWorkerMessages = workerInvocation.includePriorWorkerMessages;
      inheritedCallIds.push(...savedMessages.filter(message => inputMessageIds.has(message.id!)).flatMap(readMessageToolCallIds));
      return {
        input: { messages, workerInvocation },
        settlement: {
          initialDelegationId,
          priorDeliverableUris: workerInvocation.priorDeliverableUris,
        },
      };
    },
  };
}
