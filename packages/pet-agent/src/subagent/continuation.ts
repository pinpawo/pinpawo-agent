import type { BaseMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import { createMiddleware } from 'langchain';
import { z } from 'zod';
import { getAgentMessageMetadata } from '../agent/messages/metadata';
import { createToolProtocolMiddleware } from '../agent/orchestrator/modelInvocation';
import type { SubagentRunInput } from '../types/subagent';
import { readMessageToolCallIds } from '../utils/messages';

const delegationInputSchema = z.object({
  workerInvocation: z.object({
    delegationId: z.string(),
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

export function createDelegationContinuation(
  input: SubagentRunInput,
  inputMessageIds: Set<string>,
  fitsModelInput: (messages: BaseMessage[]) => boolean,
) {
  const { continuation, messages } = input;
  if (!continuation) return;

  const currentPublicIds = [...inputMessageIds];
  // Only the model and its context budget use the rendered Root view.
  // The checkpoint and collision checks still own every original call ID.
  const { modelMessages } = continuation;
  const briefing = modelMessages.at(-1);
  const publicMessages = modelMessages.slice(0, -1);
  const inheritedCallIds: string[] = [];
  const publicCallIds = new Set(messages.flatMap(readMessageToolCallIds));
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
      let invocation: NonNullable<typeof previous>;
      if (previous?.delegationId === continuation.delegationId) {
        invocation = previous;
      } else {
        const publicIds = new Set([...currentPublicIds, ...(previous?.publicIds ?? [])]);
        const priorEvidence = allMessages.filter(message => !publicIds.has(message.id!)
          && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget');
        const hasCallIdCollision = priorEvidence.some(message =>
          readMessageToolCallIds(message).some(id => publicCallIds.has(id)));
        invocation = {
          delegationId: continuation.delegationId,
          inputIds: allMessages.flatMap(message => message.id ? [message.id] : []),
          publicIds: [...publicIds],
          includePriorWorkerMessages: !hasCallIdCollision && fitsModelInput([...modelMessages, ...priorEvidence]),
          priorDeliverableUris: previous ? continuation.readDeliverableUris(request.state) : [],
        };
      }

      for (const id of invocation.inputIds) inputMessageIds.add(id);
      const publicIds = new Set(invocation.publicIds);
      const isPrivate = (message: BaseMessage) => !publicIds.has(message.id!);
      const inherited = allMessages.filter(message => inputMessageIds.has(message.id!));
      inheritedCallIds.splice(0, inheritedCallIds.length, ...inherited.flatMap(readMessageToolCallIds));
      const priorEvidence = invocation.includePriorWorkerMessages ? inherited.filter(message => isPrivate(message)
        && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget') : [];
      // Keep the current Root call/result pairs in canonical order at the model boundary.
      const response = await handler({
        ...request,
        messages: [
          ...publicMessages,
          ...priorEvidence,
          ...(briefing ? [briefing] : []),
          ...request.messages.filter(message => isPrivate(message) && !inputMessageIds.has(message.id!)),
        ],
      });
      // LangChain commits the model response and this update together, before
      // running any tool or pausing for its approval.
      return invocation === previous ? response : new Command({ update: { workerInvocation: invocation } });
    },
  });

  return {
    modelInput,
    toolProtocol: createToolProtocolMiddleware({ reservedToolCallIds: inheritedCallIds }),
    settle(state: unknown) {
      const invocation = readInvocation(state);
      for (const id of invocation?.inputIds ?? []) inputMessageIds.add(id);
      return { priorDeliverableUris: invocation?.priorDeliverableUris ?? [] };
    },
  };
}
