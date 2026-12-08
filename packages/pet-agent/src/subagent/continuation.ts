import type { BaseMessage } from '@langchain/core/messages';
import type { LangGraphRunnableConfig, StateSnapshot } from '@langchain/langgraph';
import { createMiddleware } from 'langchain';
import { createHash } from 'node:crypto';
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

function workerCheckpointConfig(config: LangGraphRunnableConfig, checkpointDelegationId: string) {
  const suffix = createHash('sha256').update(checkpointDelegationId).digest('hex').slice(0, 24);
  const namespace = config.configurable?.checkpoint_ns;
  return {
    ...config,
    configurable: { ...config.configurable, checkpoint_ns: [namespace, `worker-${suffix}`].filter(Boolean).join('|') },
  };
}

export function readSubagentMessages(state: unknown): BaseMessage[] | null {
  if (typeof state === 'object' && state !== null && 'messages' in state && Array.isArray(state.messages)) {
    return state.messages;
  }
  return null;
}

type ReadCheckpoint = (config: LangGraphRunnableConfig) => Promise<StateSnapshot>;

async function selectDelegationCheckpoint(
  config: LangGraphRunnableConfig,
  getState: ReadCheckpoint,
  continuation: NonNullable<SubagentRunInput['continuation']>,
) {
  const { delegationId, checkpointDelegationId, precedingDelegationId, key } = continuation;
  const readCheckpoint = async (id: string) => {
    const childConfig = workerCheckpointConfig(config, id);
    const snapshot = await getState(childConfig);
    const invocation = delegationInputSchema.parse(snapshot.values).workerInvocation;
    return { checkpointDelegationId: id, config: childConfig, snapshot, invocation };
  };

  // Prefer an invocation already started in its own namespace, including on a fork.
  const current = await readCheckpoint(delegationId);
  if (current.invocation) {
    if (current.invocation.delegationId !== delegationId) {
      throw new Error('The Worker checkpoint belongs to a different delegation.');
    }
    return current;
  }
  if (!checkpointDelegationId || checkpointDelegationId === delegationId) return current;
  const prior = await readCheckpoint(checkpointDelegationId);
  // Resume the same paused invocation. A new invocation can only reuse the settled predecessor on this branch.
  if (prior.invocation?.delegationId === delegationId
    || (prior.invocation?.key === key && prior.snapshot.next.length === 0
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
    async prepare(config: LangGraphRunnableConfig, getState: ReadCheckpoint) {
      const checkpoint = await selectDelegationCheckpoint(config, getState, continuation);
      const { snapshot, invocation: previous } = checkpoint;
      const savedMessages = readSubagentMessages(snapshot.values) ?? [];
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
          priorDeliverableUris: previous ? continuation.readDeliverableUris(snapshot.values) : [],
        };
      }
      includePriorWorkerMessages = workerInvocation.includePriorWorkerMessages;
      inheritedCallIds.push(...savedMessages.filter(message => inputMessageIds.has(message.id!)).flatMap(readMessageToolCallIds));
      return {
        config: checkpoint.config,
        input: { messages, workerInvocation },
        settlement: {
          checkpointDelegationId: checkpoint.checkpointDelegationId,
          priorDeliverableUris: workerInvocation.priorDeliverableUris,
        },
      };
    },
  };
}
