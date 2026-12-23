import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../../messages';
import { identity } from './controlContext';
import { QUERY_AGENT_MESSAGES } from './tools/queryAgentMessages';
import { capabilityDetailsWorkRecord } from './tools/detailsTool';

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
    let copy = AIMessage.isInstance(message) ? new AIMessage({ ...message })
      : ToolMessage.isInstance(message) ? capabilityDetailsWorkRecord(new ToolMessage({ ...message })) : message;
    // Execution history belongs to the Worker. Retain a paired receipt only.
    if (ToolMessage.isInstance(copy) && copy.name === QUERY_AGENT_MESSAGES && copy.status !== 'error') {
      copy = new ToolMessage({ name: copy.name, tool_call_id: copy.tool_call_id, status: copy.status,
        content: 'This history query was local to the previous decision.' });
    }
    const dispatch = dispatching && index === messages.length - 1
      && AIMessage.isInstance(copy) && Boolean(copy.tool_calls?.length);
    copy.id = identity('supervisor-message', runId, message.id ?? (ToolMessage.isInstance(message) ? message.tool_call_id : String(index)));
    return setAgentMessageMetadata(copy, { lane: dispatch ? undefined : 'supervisor',
      runId, ...(dispatch ? { source: 'supervisor' } : {}) });
  });
}
