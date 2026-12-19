import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { MemorySaver } from '@langchain/langgraph';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createRunSupervisorAgent } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import type { PendingDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { acceptanceGoal, type RunSupervisorState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import type { OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import type { Arm } from './queue-root-cases';
import { queueRootRunner, type GoalView } from './queue-root-runner';

export const pending = (plan?: RunSupervisorState) =>
  plan?.plan.filter(i => i.status === 'pending').map(i => i.capability) ?? [];

export function setupTurn(arm: Arm, model: BaseChatModel, idPrefix: string, goalView?: GoalView) {
  const runSupervisorRunner = arm === 'baseline' ? createRunSupervisorAgent({ model })
    : queueRootRunner(model, idPrefix, arm, goalView);
  return { runSupervisorRunner, inspect };
}

// Compare each execution to the handoff that started it, even if the model
// later edits the item or compaction removes the receipt from the final state.
async function inspect(checkpoint: MemorySaver, thread_id: string, runId: string) {
  const errors = new Set<string>();
  const handoffs = new Map<string, PendingDelegation>();
  const observed = new Map<string, ReturnType<typeof readCapabilityExecutions>[number]>();
  let snapshots = 0;
  for await (const tuple of checkpoint.list({ configurable: { thread_id } })) {
    const root = tuple.checkpoint.channel_values as Partial<OrchestratorStateType>;
    if (tuple.config.configurable?.checkpoint_ns || root.runId !== runId || !root.runSupervisorState) continue;
    snapshots++;
    const handoff = root.runPendingDelegation;
    if (handoff) {
      const { item, origin, goal } = handoff;
      const plan = root.runSupervisorState;
      const owned = origin.source === 'independent'
        ? goal === root.runUserRequest
        : plan.runId === runId && goal === acceptanceGoal(plan) && plan.plan.some(i =>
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
  for (const { call, execution, source, goal } of records) {
    const handoff = call.id && handoffs.get(call.id);
    if (!handoff || handoff.origin.source !== source || handoff.goal !== goal || handoff.briefing !== execution.briefing
      || handoff.item.id !== execution.workItemId || handoff.item.capability !== execution.capability
      || handoff.item.objective !== execution.task) errors.add('ownership');
  }
  return { snapshots, errors: [...errors], records };
}
