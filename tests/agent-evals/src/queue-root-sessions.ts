import type { MemorySaver, Send } from '@langchain/langgraph';
import { TASKS } from '@langchain/langgraph-checkpoint';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import type { PendingDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import type { RunSupervisorState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { capabilityExecutionInput, readDelegationHandoff } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/delegationHandoff';
import type { CapabilityTask } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/parallelDelegations';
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
    // Parallel selections live on individual Send inputs. Check each against
    // the Root queue at dispatch, independent of the returning receipts.
    const sends = tuple.checkpoint.channel_values[TASKS] as Send<string, CapabilityTask>[] | undefined;
    const branches = sends?.filter(s => s.node === 'capability' && s.args.parallel).map(s => s.args) ?? [];
    for (const task of [root, ...branches]) {
      const handoff = task.runPendingDelegation;
      if (!handoff) continue;
      const { item } = handoff;
      const plan = root.runSupervisorState;
      const owned = plan.runId === runId && plan.plan.some(i =>
        i.id === item.id && i.status === 'pending' && i.capability === item.capability && i.objective === item.objective);
      const work = readDelegationHandoff({ runId: task.runId, messages: task.messages ?? [], runPendingDelegation: handoff });
      if (task.runId !== runId || !work || !owned || task.runIterationCount === undefined) {
        errors.add('ownership');
        continue;
      }
      const { delegationId } = capabilityExecutionInput(work, runId, task.runIterationCount, handoff.toolCallId);
      handoffs.set(delegationId, handoff);
    }
    for (const record of readCapabilityExecutions(root.messages ?? [])) {
      if (record.metadata.runId === runId) observed.set(record.execution.delegationId, record);
    }
  }
  if (!snapshots) throw new Error('Missing measured Root checkpoint');
  const records = [...observed.values()];
  for (const { call, execution } of records) {
    const handoff = handoffs.get(execution.delegationId);
    if (!handoff || handoff.toolCallId !== call.id
      || call.args.item !== handoff.item.id || (call.args.briefing ?? '') !== handoff.briefing
      || handoff.briefing !== execution.briefing
      || handoff.item.id !== execution.workItemId || handoff.item.capability !== execution.capability
      || handoff.item.objective !== execution.task) errors.add('ownership');
  }
  return { snapshots, errors: [...errors], records };
}
