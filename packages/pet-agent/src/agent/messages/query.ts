import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  DELEGATE_CAPABILITY_TOOL_NAME,
  ENTRY_ROUTING_LANE,
  EVIDENCE_LANE,
  GOAL_LANE,
  SUPERVISOR_LANE,
  delegationMessageScopesEqual,
  getAgentMessageDelegationScope,
  getAgentMessageLane,
  getAgentMessageMetadata,
  getAgentMessageRunId,
  isCapabilityMessageLane,
  isSummarizedMessage,
  isSyntheticAgentMessage,
  type CapabilityMessageLane,
  type DelegationMessageScope,
} from './metadata';

export type AgentMessageSelectionExclusionReason =
  | 'main_not_selected'
  | 'entry_routing_not_selected'
  | 'goal_not_selected'
  | 'evidence_not_selected'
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

type GoalRange = 'latest' | 'all' | { runId: string };

export type AgentMessageQuery = {
  /** Include the untagged main conversation. */
  main(): AgentMessageQuery;
  /** Include Entry's routing calls, confirmations and errors in their original positions. */
  entryRouting(runId?: string): AgentMessageQuery;
  /** Select an explicit goal for one run, or inspect historical goals in conversation order. */
  goals(range: GoalRange): AgentMessageQuery;
  /** Published Worker progress is opt-in and scoped to the current work. */
  evidence(accept: (message: BaseMessage) => boolean): AgentMessageQuery;
  /** Include only the Supervisor working messages owned by this business run. */
  supervisor(runId: string): AgentMessageQuery;
  /** Include the private messages for one exact delegation scope. */
  delegation(scope: DelegationMessageScope): AgentMessageQuery;
  /** Within an isolated Worker checkpoint, include this lane across runs and delegations. */
  workerHistory(lane: CapabilityMessageLane): AgentMessageQuery;
  select(): AgentMessageSelection;
};

type AgentMessageQueryState = {
  includeMain: boolean;
  evidence?: (message: BaseMessage) => boolean;
  entryRouting: 'all' | readonly string[];
  goals?: GoalRange;
  delegationScopes: readonly DelegationMessageScope[];
  workerLanes: readonly CapabilityMessageLane[];
  supervisorRunIds: readonly string[];
};

function messageIdentity(message: BaseMessage, index: number) {
  return message.id ?? `canonical:${index.toString()}`;
}

function createQuery(
  canonicalMessages: readonly BaseMessage[],
  state: AgentMessageQueryState,
): AgentMessageQuery {
  return Object.freeze({
    evidence(accept: (message: BaseMessage) => boolean) {
      return createQuery(canonicalMessages, { ...state, evidence: accept });
    },
    main() {
      return state.includeMain
        ? createQuery(canonicalMessages, state)
        : createQuery(canonicalMessages, { ...state, includeMain: true });
    },
    entryRouting(runId?: string) {
      const entryRouting = runId === undefined || state.entryRouting === 'all'
        ? 'all' : [...state.entryRouting, runId];
      return createQuery(canonicalMessages, { ...state, entryRouting });
    },
    goals(range: GoalRange) {
      return createQuery(canonicalMessages, { ...state, goals: state.goals === 'all' ? 'all' : range });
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
    workerHistory(lane: CapabilityMessageLane) {
      if (!isCapabilityMessageLane(lane) || !lane.slice('capability:'.length).trim()) {
        throw new Error('Worker history requires a named capability lane.');
      }
      return createQuery(canonicalMessages, state.workerLanes.includes(lane)
        ? state : { ...state, workerLanes: [...state.workerLanes, lane] });
    },
    supervisor(runId: string) {
      if (!runId.trim()) throw new Error('Supervisor message selection requires a run id.');
      return createQuery(canonicalMessages, state.supervisorRunIds.includes(runId)
        ? state : { ...state, supervisorRunIds: [...state.supervisorRunIds, runId] });
    },
    select() {
      const messages: BaseMessage[] = [];
      const selectedMessageIds: string[] = [];
      const excluded: AgentMessageSelectionDiagnostics['excluded'] = [];
      let lastGoal = -1;
      const goals = state.goals;
      if (goals && goals !== 'all') {
        for (let i = canonicalMessages.length - 1; i >= 0; i--) {
          if (getAgentMessageLane(canonicalMessages[i]) !== GOAL_LANE) continue;
          if (goals !== 'latest' && getAgentMessageRunId(canonicalMessages[i]) !== goals.runId) continue;
          lastGoal = i;
          break;
        }
      }

      canonicalMessages.forEach((message, index) => {
        const messageId = messageIdentity(message, index);
        const lane = getAgentMessageLane(message);
        if (lane === EVIDENCE_LANE && !state.evidence?.(message)) {
          excluded.push({ messageId, reason: state.evidence ? 'scope_mismatch' : 'evidence_not_selected' });
          return;
        }
        if (lane === GOAL_LANE && state.goals !== 'all' && index !== lastGoal) {
          excluded.push({ messageId, reason: 'goal_not_selected' });
          return;
        }
        if (lane === ENTRY_ROUTING_LANE && state.entryRouting !== 'all'
          && !state.entryRouting.includes(getAgentMessageRunId(message) ?? '')) {
          excluded.push({ messageId, reason: state.entryRouting.length ? 'scope_mismatch' : 'entry_routing_not_selected' });
          return;
        }
        if (!lane && !state.includeMain) {
          excluded.push({ messageId, reason: 'main_not_selected' });
          return;
        }
        if (!lane || lane === ENTRY_ROUTING_LANE || lane === GOAL_LANE || lane === EVIDENCE_LANE) {
          messages.push(message);
          selectedMessageIds.push(messageId);
          return;
        }
        if (lane === SUPERVISOR_LANE) {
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
        const workerHistory = state.workerLanes.includes(lane);
        if (!workerHistory && state.delegationScopes.length === 0) {
          excluded.push({ messageId, reason: state.workerLanes.length ? 'scope_mismatch' : 'delegation_not_selected' });
          return;
        }

        const scope = getAgentMessageDelegationScope(message);
        if (!scope) {
          throw new Error(
            `Delegation lane message ${message.id ?? '(missing id)'} is missing delegationId or another part of its complete scope.`,
          );
        }
        if (!workerHistory && !state.delegationScopes.some((candidate) =>
          delegationMessageScopesEqual(candidate, scope))) {
          excluded.push({ messageId, reason: 'scope_mismatch' });
          return;
        }
        messages.push(message);
        selectedMessageIds.push(messageId);
      });

      return {
        messages,
        diagnostics: {
          canonicalMessageCount: canonicalMessages.length,
          selectedMessageIds,
          excluded,
        },
      };
    },
  });
}

/** Select canonical history by ownership. Invocation inputs are assembled separately. */
export function queryAgentMessages(
  canonicalMessages: readonly BaseMessage[],
): AgentMessageQuery {
  const snapshot = [...canonicalMessages];
  return createQuery(snapshot, {
    includeMain: false,
    entryRouting: [],
    delegationScopes: [],
    workerLanes: [],
    supervisorRunIds: [],
  });
}

// Raw history remains available to Session, receipt readers and call ID reservation.
// Only the model context and its retention decisions skip summarized originals.
export function modelContextMessages(messages: readonly BaseMessage[]) {
  return messages.filter(message => !isSummarizedMessage(message));
}

export function mainConversationMessages(messages: readonly BaseMessage[]) {
  return queryAgentMessages(messages).main().select().messages;
}

/** The accepted handoff stays in Entry's lane across Supervisor and Worker steps. */
export function acceptedEntryRoute(messages: readonly BaseMessage[], runId: string) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (getAgentMessageLane(message) !== ENTRY_ROUTING_LANE || getAgentMessageRunId(message) !== runId) continue;
    return ToolMessage.isInstance(message) && message.status !== 'error' ? message.name : undefined;
  }
}

/** The untagged main conversation, exactly what `main()` selects. */
export function isMainConversationMessage(message: BaseMessage): boolean {
  return getAgentMessageLane(message) === null;
}

/** A main-lane record that belongs in the public conversation. */
export function isPublicConversationMessage(message: BaseMessage): boolean {
  if (!isMainConversationMessage(message) || isSyntheticAgentMessage(message)) return false;
  // Root removes the Supervisor batch on fan-out. Only the individual native
  // requests returned by the branches own receipts and stable message IDs.
  const batch = AIMessage.isInstance(message) && getAgentMessageMetadata(message).source === 'supervisor'
    && message.tool_calls && message.tool_calls.length > 1
    && message.tool_calls.every(call => call.name === DELEGATE_CAPABILITY_TOOL_NAME);
  return !batch;
}
