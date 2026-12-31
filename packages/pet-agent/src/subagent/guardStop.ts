import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { setAgentMessageMetadata } from '../agent/messages/metadata';
import { messageHasToolCalls } from '../utils/messages';

export const SUBAGENT_GUARD_STOP_MARKER_KEY = 'subagentGuardStop' as const;

export const SUBAGENT_GUARD_STOP_REASONS = [
  'subagent_iteration_limit_reached',
  'subagent_context_limit_reached',
] as const;

export type SubagentGuardStopReason = typeof SUBAGENT_GUARD_STOP_REASONS[number];

/** Keep the framework's stopping message distinct from a task deliverable. */
export function markSubagentGuardStop(
  message: AIMessage,
  reason: SubagentGuardStopReason,
): AIMessage {
  setAgentMessageMetadata(message, { [SUBAGENT_GUARD_STOP_MARKER_KEY]: reason });
  return message;
}

function isSubagentGuardStopReason(value: unknown): value is SubagentGuardStopReason {
  return typeof value === 'string'
    && (SUBAGENT_GUARD_STOP_REASONS as readonly string[]).includes(value);
}

export function readSubagentGuardStopReason(message: BaseMessage): SubagentGuardStopReason | null {
  const pinpawo = (message as { additional_kwargs?: { pinpawo?: unknown } }).additional_kwargs?.pinpawo;
  if (!pinpawo || typeof pinpawo !== 'object') {
    return null;
  }
  const value = (pinpawo as Record<string, unknown>)[SUBAGENT_GUARD_STOP_MARKER_KEY];
  return isSubagentGuardStopReason(value) ? value : null;
}

export function isSubagentGuardStopMessage(message: BaseMessage): boolean {
  return readSubagentGuardStopReason(message) !== null;
}

/** Both the Worker and its published evidence use only this invocation's original tail. */
export function readInvocationOutput(message: BaseMessage | undefined): string | null {
  if (!AIMessage.isInstance(message) || readSubagentGuardStopReason(message) || messageHasToolCalls(message)) {
    return null;
  }
  const text = message.text;
  return text.trim() ? text : null;
}
