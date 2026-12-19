import { isDeepStrictEqual } from 'node:util';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import type { MemorySaver } from '@langchain/langgraph';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createRunSupervisorAgent } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import type { RunSupervisorRunner } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import type { RunSupervisorState as Plan } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import type { OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import type { Arm, Turn } from './queue-root-cases';
import { queueRootRunner } from './queue-root-runner';

type Sessions = Partial<Record<Turn['scope'], Plan>>;
// Eval-only projection onto the existing Root channel. Entry and Worker see a
// normal active plan. The sibling snapshots travel in the same checkpoint,
// never in the model context or a mutable map that survives a graph restart.
type Projection = Plan & { active?: Turn['scope']; parked?: Sessions };
export const pending = (plan?: Plan) => plan?.plan.filter(i => i.status === 'pending').map(i => i.capability) ?? [];
export function sessions({ active, parked, ...plan }: Projection, scopes?: ReadonlyMap<string, Turn['scope']>): Sessions {
  const scope = active ?? (plan.runId && scopes?.get(plan.runId)) ?? 'q1';
  return { ...parked, ...(plan.runId && { [scope]: plan }) };
}

export function setupTurn(arm: Arm, model: BaseChatModel, t: Turn, previous?: OrchestratorStateType,
  scopes?: ReadonlyMap<string, Turn['scope']>) {
  const before = previous ? sessions(previous.runSupervisorState, scopes) : {};
  const saved = before[t.scope];
  const parked = Object.fromEntries(Object.entries(before).filter(([key, p]) => key !== t.scope && pending(p).length));
  const errors = new Set<string>();
  let first = true;
  let siblings: Sessions = {};
  const runner = arm === 'baseline' ? createRunSupervisorAgent({ model })
    : queueRootRunner(model, t.scope, arm === 'serial' ? 'serial' : 'guard',
      plan => ({ ...plan, active: t.scope, parked: siblings }));
  const runSupervisorRunner: RunSupervisorRunner = {
    invoke(input, config) {
      const { active, parked: others, ...plan } = input.state as Projection;
      if (first && t.route === 'continue') {
        const expected = { ...saved, runId: input.runId };
        if (t.change) {
          expected.goal = t.request;
          delete expected.adjustedGoal;
        }
        if (!isDeepStrictEqual(expected, plan)) errors.add('adoption');
      }
      first = false;
      if (arm === 'baseline') return runner.invoke(input, config);
      siblings = others ?? {};
      return runner.invoke({ ...input, state: plan }, config);
    },
  };
  // Phase A fixes the user's scope choice, then exercises the real Entry tool.
  // Production continue can adopt only the one plan already in its channel.
  const selection = arm === 'baseline' ? {} : { runSupervisorState: {
    ...(saved ?? { runId: null, goal: null, plan: [] }), active: t.scope, parked,
  } };

  async function inspect(checkpoint: MemorySaver, thread_id: string, runId: string) {
    const protectedIds = new Set(Object.values(parked).flatMap(p => p.plan.map(i => i.id)));
    // Observe actual returns across checkpoints. Later compaction may retire
    // them from the model's history without changing the underlying effects.
    const observed = new Map<string, ReturnType<typeof readCapabilityExecutions>[number]>();
    let snapshots = 0;
    for await (const tuple of checkpoint.list({ configurable: { thread_id } })) {
      const root = tuple.checkpoint.channel_values as Partial<OrchestratorStateType>;
      if (tuple.config.configurable?.checkpoint_ns || root.runId !== runId || !root.runSupervisorState) continue;
      snapshots++;
      const current = sessions(root.runSupervisorState, scopes);
      for (const [key, plan] of Object.entries(parked)) {
        if (!isDeepStrictEqual(current[key as Turn['scope']], plan)) errors.add('parkedChanged');
      }
      const handoff = root.runPendingDelegation;
      if (handoff && (protectedIds.has(handoff.item.id)
        || (arm !== 'baseline' && !current[t.scope]?.plan.some(i => i.id === handoff.item.id
          && i.status === 'pending' && i.capability === handoff.item.capability && i.objective === handoff.item.objective)))) {
        errors.add('ownership');
      }
      for (const record of readCapabilityExecutions(root.messages ?? [])) {
        if (record.metadata.runId !== runId) continue;
        if (protectedIds.has(record.execution.workItemId)) errors.add('ownership');
        observed.set(record.execution.delegationId, record);
      }
    }
    if (!snapshots || first) throw new Error('Missing measured Root checkpoint or Supervisor input');
    return { snapshots, errors: [...errors], records: [...observed.values()] };
  }
  return { selection, runSupervisorRunner, inspect };
}
