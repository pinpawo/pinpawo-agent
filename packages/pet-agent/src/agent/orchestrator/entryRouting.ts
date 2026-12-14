import { ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageRunId, isEntryRoutingMessage } from '../messages';

export const DELEGATE_ONCE_TOOL_NAME = 'delegate_once';

/** Only this run's successful Entry handoff can opt it into explicit Once. */
export function hasEntryOnceHandoff(messages: readonly BaseMessage[], runId: string) {
  return messages.some(message => ToolMessage.isInstance(message)
    && message.name === DELEGATE_ONCE_TOOL_NAME && message.status !== 'error'
    && isEntryRoutingMessage(message) && getAgentMessageRunId(message) === runId);
}
