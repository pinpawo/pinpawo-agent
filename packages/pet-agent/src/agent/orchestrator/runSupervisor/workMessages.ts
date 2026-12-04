import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../../messages';
import { identity, type SupervisorControlContext } from './controlContext';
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
  context: SupervisorControlContext,
  messages: readonly BaseMessage[],
  dispatching = false,
) {
  // A submit_work call and its responses are private to this invocation,
  // including when the model submits independent work during a Plan turn.
  let privateSubmission = false;
  const records = messages.filter(message => {
    if (!ToolMessage.isInstance(message)) {
      privateSubmission = AIMessage.isInstance(message) && Boolean(message.tool_calls?.some(call => call.name === 'submit_work'));
    }
    return !privateSubmission;
  });
  return records.map((message, index) => {
    const copy = AIMessage.isInstance(message) ? new AIMessage({ ...message })
      : ToolMessage.isInstance(message) ? capabilityDetailsWorkRecord(new ToolMessage({ ...message })) : message;
    const dispatch = dispatching && index === records.length - 1
      && AIMessage.isInstance(copy) && Boolean(copy.tool_calls?.length);
    copy.id = identity('supervisor-message', context.runId, message.id ?? (ToolMessage.isInstance(message) ? message.tool_call_id : String(index)));
    return setAgentMessageMetadata(copy, { lane: dispatch ? undefined : 'supervisor',
      runId: context.runId, taskId: context.taskId, ...(dispatch ? { source: 'supervisor' } : {}) });
  });
}
