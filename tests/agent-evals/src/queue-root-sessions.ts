import type { MemorySaver } from '@langchain/langgraph';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import type { PendingDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import type { RunSupervisorState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import type { OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state';

export const pending = (plan?: RunSupervisorState) =>
  plan?.plan.filter(i => i.status === 'pending').map(i => i.capability) ?? [];

// Compare each execution to the handoff that started it, even if the model
// later edits the item or compaction removes the receipt from the final state.
export async function inspect(checkpoint: MemorySaver, thread_id: string, runId: string) {
  const errors = new Set<string>();
  const handoffs = new Map<string, PendingDelegation>();
  const observed = new Map<string, ReturnType<typeof readCapabilityExecutions>[number]>();
  let snapshots = 0;
  // This fixture runs one turn at a time. MemorySaver lists newest first,
  // so there is no need to decode older turns or any Worker checkpoints.
  for await (const tuple of checkpoint.list({ configurable: { thread_id, checkpoint_ns: '' } })) {
    const root = tuple.checkpoint.channel_values as Partial<OrchestratorStateType>;
    if (root.runId !== runId) break;
    if (!root.runSupervisorState) continue;
    snapshots++;
    const handoff = root.runPendingDelegation;
    if (handoff) {
      const { item } = handoff;
      const plan = root.runSupervisorState;
      const owned = plan.runId === runId && plan.plan.some(i =>
        i.id === item.id && i.status === 'pending' && i.capability === item.capability && i.objective === item.objective);
      if (handoff.runId !== runId || !owned) errors.add('ownership');
      handoffs.set(handoff.toolCallId, handoff);
    }
    for (const record of readCapabilityExecutions(root.messages ?? [])) {
      if (record.metadata.runId === runId) observed.set(record.execution.delegationId, record);
    }
  }
  if (!snapshots) throw new Error('Missing measured Root checkpoint');
  const records = [...observed.values()];
  for (const { call, execution } of records) {
    const handoff = call.id && handoffs.get(call.id);
    if (!handoff || call.args.item !== handoff.item.id || (call.args.briefing ?? '') !== handoff.briefing
      || handoff.briefing !== execution.briefing
      || handoff.item.id !== execution.workItemId || handoff.item.capability !== execution.capability
      || handoff.item.objective !== execution.task) errors.add('ownership');
  }
  return { snapshots, errors: [...errors], records };
}
