import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../../messages';
import { identity, type SupervisorControlContext } from './controlContext';
import { capabilityDetailsWorkRecord } from './tools/detailsTool';

function toolWorkRecord(message: ToolMessage) {
  // Submission guidance describes the live handoff. Replaying it after the
  // Worker returns would incorrectly tell Supervisor that execution is pending.
  if (message.name === 'submit_work' && message.status !== 'error' && message.artifact) {
    return new ToolMessage({ ...message, content: JSON.stringify(message.artifact), artifact: undefined });
  }
  return capabilityDetailsWorkRecord(new ToolMessage({ ...message }));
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
  context: SupervisorControlContext,
  messages: readonly BaseMessage[],
  dispatching = false,
) {
  return messages.map((message, index) => {
    const copy = AIMessage.isInstance(message) ? new AIMessage({ ...message })
      : ToolMessage.isInstance(message) ? toolWorkRecord(message) : message;
    const dispatch = dispatching && index === messages.length - 1
      && AIMessage.isInstance(copy) && Boolean(copy.tool_calls?.length);
    copy.id = identity('supervisor-message', context.runId, message.id ?? (ToolMessage.isInstance(message) ? message.tool_call_id : String(index)));
    return setAgentMessageMetadata(copy, { lane: dispatch ? undefined : 'supervisor',
      runId: context.runId, ...(dispatch ? { source: 'supervisor' } : {}) });
  });
}
