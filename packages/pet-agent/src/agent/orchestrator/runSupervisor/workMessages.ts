import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { countTokensApproximately, type ModelRequest } from 'langchain';
import { EVIDENCE_LANE, SUPERVISOR_LANE, getAgentMessageLane, setAgentMessageMetadata } from '../../messages';
import { QUERY_AGENT_MESSAGES } from './tools/queryAgentMessages';
import { capabilityDetailsWorkRecord } from './tools/detailsTool';

function isQueryResult(message: BaseMessage): message is ToolMessage {
  return ToolMessage.isInstance(message) && getAgentMessageLane(message) !== EVIDENCE_LANE
    && message.name === QUERY_AGENT_MESSAGES && message.status !== 'error';
}

// Only history results may shrink to fit the shared budget. Native Evidence stays intact.
export function fitHistoryResults(
  messages: BaseMessage[], request: Pick<ModelRequest, 'systemMessage' | 'tools'>, budget: number,
) {
  if (!messages.some(isQueryResult)) return;
  // LangChain counts parsed calls only. A provider can also send raw-only
  // calls, for example malformed JSON followed by a tool error.
  const estimate = (rows: BaseMessage[]) => countTokensApproximately(rows) + rows.reduce((total, row) => {
    if (!AIMessage.isInstance(row) || row.tool_calls?.length || !row.additional_kwargs.tool_calls?.length) return total;
    return total + countTokensApproximately([new AIMessage(JSON.stringify(row.additional_kwargs.tool_calls))]);
  }, 0);
  let excess = estimate(messages) + countTokensApproximately([request.systemMessage], request.tools) - budget;
  if (excess <= 0) return;
  for (const [index, message] of messages.entries()) {
    if (excess <= 0) break;
    if (!isQueryResult(message)) continue;
    const notice = new ToolMessage({ id: message.id, name: message.name, tool_call_id: message.tool_call_id, status: 'error',
      content: 'Lookup omitted to fit the context window. Try compact detail, a smaller limit, or a single message_id.' });
    const saved = countTokensApproximately([message]) - countTokensApproximately([notice]);
    if (saved <= 0) continue;
    messages[index] = notice;
    excess -= saved;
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
