import { AIMessage, BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { createMiddleware } from 'langchain';
import { z } from 'zod/v4';
import { readMessageToolCallIds } from '../../../utils/messages';
import { getAgentMessageMetadata } from '../../messages';

const continuationIdentitySchema = z.object({
  workItemId: z.string(),
  capability: z.string(),
  runId: z.string(),
  taskId: z.string(),
  delegationId: z.string(),
  workdir: z.string().nullable(),
  authorizationGeneration: z.string(),
});
export type ContinuationIdentity = z.infer<typeof continuationIdentitySchema>;

const continuationSchema = continuationIdentitySchema.extend({ messageIds: z.array(z.string()) });

/** Keep complete native exchanges in child history order, including linked attachments. */
function privateToolExchanges(messages: readonly BaseMessage[], excludedIds: ReadonlySet<string>) {
  const retained: BaseMessage[] = [];
  const usedCalls = new Set(messages.filter(message => message.id && excludedIds.has(message.id))
    .flatMap(readMessageToolCallIds));
  for (let index = 0; index < messages.length;) {
    const call = messages[index++]!;
    if (!AIMessage.isInstance(call) || !call.tool_calls?.length) continue;
    const expected = new Set(readMessageToolCallIds(call));
    const seen = new Set<string>();
    const group = [call] as BaseMessage[];
    let valid = expected.size === call.tool_calls.length && !call.invalid_tool_calls?.length;
    while (index < messages.length) {
      const next = messages[index]!;
      if (ToolMessage.isInstance(next)) {
        if (!expected.has(next.tool_call_id) || seen.has(next.tool_call_id)) valid = false;
        seen.add(next.tool_call_id);
      } else {
        const attachmentId = getAgentMessageMetadata(next).toolResultAttachmentCallId;
        if (!HumanMessage.isInstance(next) || typeof attachmentId !== 'string' || !seen.has(attachmentId)) break;
      }
      group.push(next);
      index++;
    }
    if (!valid || seen.size !== expected.size || [...expected].some(id => usedCalls.has(id))
      || group.some(message => !message.id || excludedIds.has(message.id)
        || getAgentMessageMetadata(message).runtimeNotice === 'subagent_budget')) continue;
    retained.push(...group);
    for (const callId of expected) usedCalls.add(callId);
  }
  return retained;
}

/** The manifest belongs to the Worker checkpoint. Root keeps only its namespace. */
export function capabilityContinuationMiddleware(identity: ContinuationIdentity, publicInput: readonly BaseMessage[]) {
  const publicIds = new Set(publicInput.map(message => message.id!));
  return createMiddleware({
    name: 'CapabilityContinuation',
    stateSchema: z.object({ capabilityContinuation: continuationSchema.optional() }),
    afterAgent: state => ({
      capabilityContinuation: {
        ...identity, messageIds: privateToolExchanges(state.messages, publicIds).map(message => message.id!),
      },
    }),
  });
}

/** A missing, legacy or incomplete manifest must never fall back to slicing a transcript. */
export function readCapabilityContinuation(channels: Record<string, unknown>, expected: ContinuationIdentity) {
  const manifest = continuationSchema.safeParse(channels.capabilityContinuation);
  const messages = channels.messages;
  if (!manifest.success || !manifest.data.messageIds.length
    || !Array.isArray(messages) || !messages.every(BaseMessage.isInstance)) return;
  const { messageIds, ...identity } = manifest.data;
  if ((Object.keys(expected) as (keyof ContinuationIdentity)[]).some(key => identity[key] !== expected[key])) return;
  const ids = new Set(messageIds);
  const eligible = privateToolExchanges(messages, new Set(messages.flatMap(message =>
    message.id && !ids.has(message.id) ? [message.id] : [])));
  // Bound the carried payload even if there is no configured model window.
  const payloadBytes = eligible.reduce((total, message) => total + Buffer.byteLength(JSON.stringify(message.toDict())), 0);
  if (payloadBytes <= 512 * 1024 && ids.size === messageIds.length
    && eligible.length === messageIds.length && eligible.every((message, index) => message.id === messageIds[index])) {
    return eligible;
  }
}
