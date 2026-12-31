import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { countTokensApproximately, type ModelRequest } from 'langchain';
import { EVIDENCE_LANE, SUPERVISOR_LANE, getAgentMessageLane, setAgentMessageMetadata } from '../../messages';
import { preview } from '../../messages/evidence/preview';
import { messageHasToolCalls } from '../../../utils/messages';
import { QUERY_AGENT_MESSAGES } from './tools/queryAgentMessages';
import { capabilityDetailsWorkRecord } from './tools/detailsTool';

function isQueryResult(message: BaseMessage): message is ToolMessage {
  return ToolMessage.isInstance(message) && getAgentMessageLane(message) !== EVIDENCE_LANE
    && message.name === QUERY_AGENT_MESSAGES && message.status !== 'error';
}

// Several Worker outputs can exceed the shared input budget together. Work
// only on the transient request. Keep native pairs intact and the full text
// available in the checkpoint for a narrower lookup.
export function fitSupervisorInput(
  messages: BaseMessage[], request: Pick<ModelRequest, 'systemMessage' | 'tools'>, budget: number,
) {
  const evidence = (message: BaseMessage) => getAgentMessageLane(message) === EVIDENCE_LANE;
  if (!messages.some(m => evidence(m) || isQueryResult(m))) return;
  // LangChain counts parsed calls only. A provider can also send raw-only
  // calls, for example malformed JSON followed by a tool error.
  const estimate = (rows: BaseMessage[]) => countTokensApproximately(rows) + rows.reduce((total, row) => {
    if (!AIMessage.isInstance(row) || row.tool_calls?.length || !row.additional_kwargs.tool_calls?.length) return total;
    return total + countTokensApproximately([new AIMessage(JSON.stringify(row.additional_kwargs.tool_calls))]);
  }, 0);
  let excess = estimate(messages) + countTokensApproximately([request.systemMessage], request.tools) - budget;
  if (excess <= 0) return;
  // An oversized lookup that cannot fit even by itself should not evict
  // the native records that prompted it.
  const removable = estimate(messages.filter(evidence));
  for (const [index, message] of messages.entries()) {
    if (excess <= removable) break;
    if (!isQueryResult(message)) continue;
    const notice = new ToolMessage({ id: message.id, name: message.name, tool_call_id: message.tool_call_id, status: 'error',
      content: 'Lookup omitted to fit the context window. Try compact detail, a smaller limit, or a single message_id.' });
    const saved = countTokensApproximately([message]) - countTokensApproximately([notice]);
    if (saved <= 0) continue;
    messages[index] = notice;
    excess -= saved;
  }
  // Prefer the requested lookup to a second full copy of a long report or result.
  for (const [index, message] of messages.entries()) {
    if (excess <= 0) return;
    if (!evidence(message) || !(ToolMessage.isInstance(message) || AIMessage.isInstance(message))) continue;
    const content = preview(message.text);
    if (content === message.text) continue;
    const compact = ToolMessage.isInstance(message)
      ? new ToolMessage({ ...message, content }) : new AIMessage({ ...message, content });
    messages[index] = compact;
    excess -= countTokensApproximately([message]) - countTokensApproximately([compact]);
  }
  // If previews still overflow, retire older batches first, then stand-alone
  // reports. Never separate a call from any of its receipts.
  for (const batch of [true, false]) {
    for (let i = 0; excess > 0 && i < messages.length;) {
      const message = messages[i];
      if (!evidence(message) || !AIMessage.isInstance(message) || messageHasToolCalls(message) !== batch) {
        i++;
        continue;
      }
      let end = i + 1;
      while (end < messages.length && evidence(messages[end]) && ToolMessage.isInstance(messages[end])) end++;
      excess -= estimate(messages.splice(i, end - i));
    }
  }
}

/**
 * Select the main delegation request and preserve private Supervisor work.
 *
 * `dispatching` is the caller's own fact — the delegation branch knows it is
 * dispatching, and the reply branch knows it is not — rather than something
 * re-derived from the shape of the last message. Only the final message of a
 * dispatching batch carries the request into main.
 */
export function supervisorWorkMessages(
  runId: string,
  messages: readonly BaseMessage[],
  dispatching = false,
) {
  return messages.map((message, index) => {
    // Never clone a private result into the serializable work record.
    const copy = isQueryResult(message)
      ? new ToolMessage({ id: message.id, name: message.name, tool_call_id: message.tool_call_id, status: message.status,
        content: 'This history query was local to the previous decision.' })
      : AIMessage.isInstance(message) ? new AIMessage({ ...message })
      : ToolMessage.isInstance(message) ? capabilityDetailsWorkRecord(new ToolMessage({ ...message })) : message;
    const dispatch = dispatching && index === messages.length - 1
      && AIMessage.isInstance(copy) && Boolean(copy.tool_calls?.length);
    return setAgentMessageMetadata(copy, { lane: dispatch ? undefined : SUPERVISOR_LANE,
      runId, ...(dispatch ? { source: 'supervisor' } : {}) });
  });
}
