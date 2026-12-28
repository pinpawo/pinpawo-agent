import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  getAgentMessageLane,
  getAgentMessageRunId,
  isEntryRoutingMessage,
  isPublicConversationMessage,
  isSyntheticAgentMessage,
  readMessageText,
} from '@pinpawo/pet-agent';
import { readLocalChatDisplayText } from './chatDisplayText';

/** Root writes and the latest graph state expose the same conversation lanes. */
export function isDisplayConversationMessage(message: BaseMessage): boolean {
  return isPublicConversationMessage(message)
    || (isEntryRoutingMessage(message) && !isSyntheticAgentMessage(message));
}

/** A receipt settles its visible call. Its body never becomes a separate chat message. */
export function readSessionMessage(message: BaseMessage) {
  if (!isDisplayConversationMessage(message)) return null;
  if (ToolMessage.isInstance(message)) {
    const settlement = message.status === 'error'
      ? { status: 'failed' as const, error: readMessageText(message) }
      : { status: 'completed' as const };
    return { role: 'tool' as const, callId: message.tool_call_id, settlement };
  }
  if (AIMessage.isInstance(message)) {
    const toolCalls = (message.tool_calls ?? []).flatMap(call =>
      call.id ? [{ id: call.id, name: call.name, args: call.args ?? {} }] : []);
    return { role: 'assistant' as const, text: readMessageText(message), toolCalls };
  }
  return HumanMessage.isInstance(message)
    ? { role: 'user' as const, text: readLocalChatDisplayText(message) ?? readMessageText(message) }
    : null;
}

/** Provider call IDs can recur. Only a later receipt in the same run and lane can settle a call. */
export class OpenSessionCalls<T> {
  private readonly pending = new Map<string, T>();

  private key(message: BaseMessage, callId: string) {
    return JSON.stringify([getAgentMessageRunId(message), getAgentMessageLane(message), callId]);
  }

  open(message: BaseMessage, callId: string, owner: T) {
    this.pending.set(this.key(message, callId), owner);
  }

  take(message: BaseMessage, callId: string) {
    const key = this.key(message, callId);
    const owner = this.pending.get(key);
    this.pending.delete(key);
    return owner;
  }
}
