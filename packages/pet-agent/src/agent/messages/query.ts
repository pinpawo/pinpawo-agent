import type { BaseMessage } from '@langchain/core/messages';
import {
  ENTRY_ROUTING_LANE,
  delegationMessageScopesEqual,
  getAgentMessageDelegationScope,
  getAgentMessageLane,
  getAgentMessageRunId,
  isCapabilityMessageLane,
  isSyntheticAgentMessage,
  type DelegationMessageScope,
} from './metadata';

export type AgentMessageSelectionExclusionReason =
  | 'main_not_selected'
  | 'entry_routing_not_selected'
  | 'delegation_not_selected'
  | 'supervisor_not_selected'
  | 'scope_mismatch'
  | 'unsupported_lane';

export type AgentMessageSelectionDiagnostics<ExtraReason extends string = never> = {
  canonicalMessageCount: number;
  selectedMessageIds: string[];
  excluded: Array<{
    messageId: string;
    reason: AgentMessageSelectionExclusionReason | ExtraReason;
  }>;
};

export type AgentMessageSelection = {
  messages: BaseMessage[];
  diagnostics: AgentMessageSelectionDiagnostics;
};

export type AgentMessageQuery = {
  /** Include the untagged main conversation. */
  main(): AgentMessageQuery;
  /** Include Entry's routing calls, confirmations and errors in their original positions. */
  entryRouting(): AgentMessageQuery;
  /** Include only the Supervisor working messages owned by this business run. */
  supervisor(runId: string): AgentMessageQuery;
  /** Include the private messages for one exact delegation scope. */
  delegation(scope: DelegationMessageScope): AgentMessageQuery;
  /** Append invocation-only messages after the selected canonical history. */
  append(...messages: readonly BaseMessage[]): AgentMessageQuery;
  /** Materialize canonical history followed by invocation-only messages. */
  select(): AgentMessageSelection;
};

type AgentMessageQueryState = {
  includeMain: boolean;
  includeEntryRouting: boolean;
  delegationScopes: readonly DelegationMessageScope[];
  supervisorRunIds: readonly string[];
  appendedMessages: readonly BaseMessage[];
};

function messageIdentity(message: BaseMessage, index: number) {
  return message.id ?? `canonical:${index.toString()}`;
}

function createQuery(
  canonicalMessages: readonly BaseMessage[],
  state: AgentMessageQueryState,
): AgentMessageQuery {
  return Object.freeze({
    main() {
      return state.includeMain
        ? createQuery(canonicalMessages, state)
        : createQuery(canonicalMessages, { ...state, includeMain: true });
    },
    entryRouting() {
      return createQuery(canonicalMessages, { ...state, includeEntryRouting: true });
    },
    delegation(scope: DelegationMessageScope) {
      if (state.delegationScopes.some((candidate) =>
        delegationMessageScopesEqual(candidate, scope))) {
        return createQuery(canonicalMessages, state);
      }
      return createQuery(canonicalMessages, {
        ...state,
        delegationScopes: [...state.delegationScopes, { ...scope }],
      });
    },
    supervisor(runId: string) {
      if (!runId.trim()) throw new Error('Supervisor message selection requires a run id.');
      return createQuery(canonicalMessages, state.supervisorRunIds.includes(runId)
        ? state : { ...state, supervisorRunIds: [...state.supervisorRunIds, runId] });
    },
    append(...messages: readonly BaseMessage[]) {
      return messages.length === 0
        ? createQuery(canonicalMessages, state)
        : createQuery(canonicalMessages, {
            ...state,
            appendedMessages: [...state.appendedMessages, ...messages],
          });
    },
    select() {
      const messages: BaseMessage[] = [];
      const selectedMessageIds: string[] = [];
      const excluded: AgentMessageSelectionDiagnostics['excluded'] = [];

      canonicalMessages.forEach((message, index) => {
        const messageId = messageIdentity(message, index);
        const lane = getAgentMessageLane(message);
        if (!lane || lane === ENTRY_ROUTING_LANE) {
          if (lane ? state.includeEntryRouting : state.includeMain) {
            messages.push(message);
            selectedMessageIds.push(messageId);
          } else {
            excluded.push({ messageId, reason: lane ? 'entry_routing_not_selected' : 'main_not_selected' });
          }
          return;
        }

        if (lane === 'supervisor') {
          const runId = getAgentMessageRunId(message);
          if (!runId) throw new Error(`Supervisor message ${messageId} is missing its run id.`);
          if (state.supervisorRunIds.includes(runId)) {
            messages.push(message);
            selectedMessageIds.push(messageId);
          } else {
            excluded.push({ messageId, reason: state.supervisorRunIds.length ? 'scope_mismatch' : 'supervisor_not_selected' });
          }
          return;
        }
        if (!isCapabilityMessageLane(lane)) {
          excluded.push({ messageId, reason: 'unsupported_lane' });
          return;
        }
        if (state.delegationScopes.length === 0) {
          excluded.push({ messageId, reason: 'delegation_not_selected' });
          return;
        }

        const scope = getAgentMessageDelegationScope(message);
        if (!scope) {
          throw new Error(
            `Delegation lane message ${message.id ?? '(missing id)'} is missing delegationId or another part of its complete scope.`,
          );
        }
        if (!state.delegationScopes.some((candidate) =>
          delegationMessageScopesEqual(candidate, scope))) {
          excluded.push({ messageId, reason: 'scope_mismatch' });
          return;
        }
        messages.push(message);
        selectedMessageIds.push(messageId);
      });

      return {
        messages: [...messages, ...state.appendedMessages],
        diagnostics: {
          canonicalMessageCount: canonicalMessages.length,
          selectedMessageIds,
          excluded,
        },
      };
    },
  });
}

/**
 * Start an immutable query over canonical Agent messages. The query selects
 * message ownership and orders invocation-only messages after canonical
 * history; provider rendering remains an internal model-runtime concern.
 */
export function queryAgentMessages(
  canonicalMessages: readonly BaseMessage[],
): AgentMessageQuery {
  const snapshot = [...canonicalMessages];
  return createQuery(snapshot, {
    includeMain: false,
    includeEntryRouting: false,
    delegationScopes: [],
    supervisorRunIds: [],
    appendedMessages: [],
  });
}

export function mainConversationMessages(messages: readonly BaseMessage[]) {
  return queryAgentMessages(messages).main().select().messages;
}

/** The untagged main conversation, exactly what `main()` selects. */
export function isMainConversationMessage(message: BaseMessage): boolean {
  return getAgentMessageLane(message) === null;
}

/**
 * A main-conversation message people see: private lanes and synthetic
 * bookkeeping are excluded. Every projection of the conversation, live or
 * from a checkpoint, uses this one rule.
 */
export function isPublicConversationMessage(message: BaseMessage): boolean {
  return isMainConversationMessage(message) && !isSyntheticAgentMessage(message);
}
