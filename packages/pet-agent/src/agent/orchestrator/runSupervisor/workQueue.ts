import { acceptanceGoal, nextPlannedItemIndex, type RunSupervisorState, type SupervisorPlanItem } from './state';

export type SupervisorQueues = {
  plan: readonly SupervisorPlanItem[];
  independent: readonly SupervisorPlanItem[];
};

export type QueueSelection = { queue: keyof SupervisorQueues; index: number };

export type DelegationTarget = {
  callId: string;
  item: SupervisorPlanItem;
  userRequest: string;
};

/** Index selects a pending item. The execution snapshot uses the item's stable id. */
export function selectDelegationTarget(
  queues: SupervisorQueues,
  selection: QueueSelection,
  request: Pick<DelegationTarget, 'callId' | 'userRequest'>,
): DelegationTarget | null {
  if (!Number.isInteger(selection.index) || selection.index < 0) return null;
  const item = queues[selection.queue][selection.index];
  return item?.status === 'pending' ? { ...request, item } : null;
}

/** Only the planned queue has a default next item. */
export function selectPlannedDelegation(state: RunSupervisorState, callId: string): DelegationTarget | null {
  const index = nextPlannedItemIndex(state);
  if (index === -1) return null;
  return selectDelegationTarget({ plan: state.plan, independent: [] }, { queue: 'plan', index },
    { callId, userRequest: acceptanceGoal(state) });
}
