import { AIMessage, BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { readMessageToolCallIds } from '../../../utils/messages';
import { getAgentMessageMetadata } from '../../messages';

export type WorkerContinuation = {
  readonly threadId: string;
  readonly workItemId: string;
  readonly capability: string;
  readonly runId: string;
  readonly taskId: string;
  readonly delegationId: string;
  readonly workdir: string | null;
  readonly authorizationGeneration: string;
  readonly messages: BaseMessage[];
};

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

function withinContinuationLimit(messages: readonly BaseMessage[]) {
  // Bound retained history even if no model window is configured.
  try {
    const payloadBytes = messages.reduce((total, message) =>
      total + Buffer.byteLength(JSON.stringify(message.toDict())), 0);
    return payloadBytes <= 512 * 1024;
  } catch {
    return false;
  }
}

/** Export only eligible Worker messages from the just-settled invocation. */
export function collectWorkerContinuation(messages: readonly BaseMessage[], publicInput: readonly BaseMessage[]) {
  const retained = privateToolExchanges(messages, new Set(publicInput.map(message => message.id!)));
  if (retained.length && withinContinuationLimit(retained)) return retained;
}

/** Read a bounded, complete native exchange from the application state. */
export function readWorkerContinuation(messages: unknown) {
  if (!Array.isArray(messages) || !messages.length || !messages.every(BaseMessage.isInstance)) return;
  const ids = new Set(messages.map(message => message.id));
  if (ids.size !== messages.length || !withinContinuationLimit(messages)) return;
  // Reject the entire snapshot if a pair or attachment is incomplete.
  const eligible = privateToolExchanges(messages, new Set<string>());
  if (eligible.length === messages.length) return eligible;
}
