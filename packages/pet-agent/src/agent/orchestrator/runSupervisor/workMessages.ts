import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { countTokensApproximately, type ModelRequest } from 'langchain';
import { SUPERVISOR_LANE, setAgentMessageMetadata } from '../../messages';
import { identity } from './controlContext';
import { QUERY_AGENT_MESSAGES } from './tools/queryAgentMessages';
import { capabilityDetailsWorkRecord } from './tools/detailsTool';

function isQueryResult(message: BaseMessage): message is ToolMessage {
  return ToolMessage.isInstance(message) && message.name === QUERY_AGENT_MESSAGES && message.status !== 'error';
}

// Parallel Workers can each fit their own window while their combined results
// overflow Supervisor's. Only replace lookup bodies in this fresh projection,
// oldest first, leaving deliveries, tool IDs and Worker history intact.
export function fitQueryResults(
  messages: BaseMessage[], request: Pick<ModelRequest, 'systemMessage' | 'tools'>, budget: number,
) {
  if (!messages.some(isQueryResult)) return;
  let excess = countTokensApproximately([request.systemMessage, ...messages], request.tools) - budget;
  for (const [index, message] of messages.entries()) {
    if (excess <= 0) break;
    if (!isQueryResult(message)) continue;
    const notice = new ToolMessage({ name: message.name, tool_call_id: message.tool_call_id, status: 'error',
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
      ? new ToolMessage({ name: message.name, tool_call_id: message.tool_call_id, status: message.status,
        content: 'This history query was local to the previous decision.' })
      : AIMessage.isInstance(message) ? new AIMessage({ ...message })
      : ToolMessage.isInstance(message) ? capabilityDetailsWorkRecord(new ToolMessage({ ...message })) : message;
    const dispatch = dispatching && index === messages.length - 1
      && AIMessage.isInstance(copy) && Boolean(copy.tool_calls?.length);
    copy.id = identity('supervisor-message', runId, message.id ?? (ToolMessage.isInstance(message) ? message.tool_call_id : String(index)));
    return setAgentMessageMetadata(copy, { lane: dispatch ? undefined : SUPERVISOR_LANE,
      runId, ...(dispatch ? { source: 'supervisor' } : {}) });
  });
}
