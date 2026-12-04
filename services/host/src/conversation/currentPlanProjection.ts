import type { AgentPlan } from '@pinpawo/agent-session';
import { AIMessage } from '@langchain/core/messages';
import { readCapabilityExecutionCall, readCapabilityExecutions } from '@pinpawo/pet-agent';

/** Project business progress directly; execution messages are not another plan. */
export function projectCurrentPlan(state: unknown): AgentPlan | null {
  const root = asRecord(state);
  const supervisor = asRecord(root?.runSupervisorState);
  if (!Array.isArray(supervisor?.plan)) return null;
  const messages = Array.isArray(root?.messages) ? root.messages : [];
  const executions = readCapabilityExecutions(messages);
  const last = messages.at(-1);
  const pending = last && AIMessage.isInstance(last) ? readCapabilityExecutionCall(last) : null;
  const args = pending && pending.metadata.runId === root?.runId ? pending.call.args : undefined;
  // Earlier plan-only checkpoints carried just the briefing for their current pending item.
  const pendingItem = args?.origin?.source === 'plan' ? args.item
    : args && typeof args.briefing === 'string' && args.briefing.trim() && Object.keys(args).length === 1
      ? supervisor.plan.find(value => asRecord(value)?.status === 'pending') : undefined;

  const items = supervisor.plan.flatMap((value) => {
    const item = asRecord(value);
    const id = readIdentifier(item?.id);
    const capability = readDisplayText(item?.capability);
    const task = readDisplayText(item?.objective);
    const status = item?.status;
    if (!id || !capability || !task || !['pending', 'completed'].includes(String(status))) return [];
    return [{ id, capability, task,
      status: status === 'completed' ? 'completed' as const
        : (pendingItem?.id === id && pendingItem.capability === capability)
          || executions.some(({ execution }) => !execution.independent && execution.workItemId === id && execution.capability === capability)
          ? 'active' as const : 'pending' as const }];
  });
  return items.length ? { items } : null;
}

export function currentPlansEqual(
  left: AgentPlan | null,
  right: AgentPlan | null,
) {
  if (left === right) return true;
  if (!left || !right || left.items.length !== right.items.length) return false;
  return left.items.every((item, index) => {
    const other = right.items[index];
    return other !== undefined
      && item.id === other.id
      && item.capability === other.capability
      && item.task === other.task
      && item.status === other.status;
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function readIdentifier(value: unknown) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function readDisplayText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
