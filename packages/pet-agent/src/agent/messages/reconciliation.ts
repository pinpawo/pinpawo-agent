import { mapStoredMessageToChatMessage, RemoveMessage, type BaseMessage } from '@langchain/core/messages';
import {
  delegationMessageScopesEqual,
  getAgentMessageDelegationScope,
  setAgentMessageDelegationScope,
  type DelegationMessageScope,
} from './metadata';

/** Replace explicitly retired scopes with the messages selected by the caller. */
export function reconcileDelegationMessages(params: {
  history: readonly BaseMessage[];
  scope: DelegationMessageScope;
  retiredScopes: readonly DelegationMessageScope[];
  messages: readonly BaseMessage[];
}): BaseMessage[] {
  const retiredIds = new Set<string>();
  const reservedIds = new Set<string>();
  for (const message of params.history) {
    if (!message.id) continue;
    const scope = getAgentMessageDelegationScope(message);
    const retired = scope && params.retiredScopes.some(candidate => delegationMessageScopesEqual(candidate, scope));
    (retired ? retiredIds : reservedIds).add(message.id);
  }
  const updates: BaseMessage[] = [];
  for (const message of params.messages) {
    if (!message.id || reservedIds.has(message.id)) {
      throw new Error('A delegation message requires an ID that does not belong to another active message.');
    }
    reservedIds.add(message.id);
    retiredIds.delete(message.id);
    // The reducer matches by message ID. Do not mutate the input instance or the provider's call IDs.
    updates.push(setAgentMessageDelegationScope(mapStoredMessageToChatMessage(message.toDict()), params.scope));
  }
  return [...Array.from(retiredIds, id => new RemoveMessage({ id })), ...updates];
}
