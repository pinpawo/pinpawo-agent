import assert from 'node:assert/strict';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { createRunSupervisorAgent } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import { Script, call } from '../queue-root-fixture';
import type { Arm, Trial } from './budget';
import { deliveryFixture, type DeliveryCase } from './delivery-fixture';
import { recheckFixture, type RecheckCase } from './recheck-fixture';
import { recheckArm, type Policy } from './recheck-prompts';
import { runStageGraph, settings } from './stage';

export async function runRecheck(arm: Policy, scenario: RecheckCase, seed: string, model: Trial['model'], worker = model) {
  return runPrepared(arm, scenario, seed, model, worker, recheckFixture(scenario, seed));
}

// The delivery arm changes only the second handoff. All four use the native Supervisor.
export async function runDelivery(arm: Arm, scenario: DeliveryCase, seed: string, model: Trial['model'], worker = model) {
  return runPrepared('after', scenario, seed, model, worker, deliveryFixture(scenario, seed, arm));
}

// Fixed setup through two real budget handoffs, including actual reads and
// writes. No script, fixture ledger or scoring signal reaches the live policy.
async function runPrepared(arm: Policy, scenario: RecheckCase | DeliveryCase, seed: string,
  model: Trial['model'], worker: Trial['model'], f: ReturnType<typeof recheckFixture>) {
  const { task, objective } = f;
  const setup = createRunSupervisorAgent({ model: new Script([
    call('capability_details', { names: ['general'] }), call('list_work'),
    call('update_plan', { add: [{ capability: 'general', objective: f.item }] }),
    ids => call('delegate_capability', { item: ids.general, briefing: f.firstBrief }),
    ids => call('delegate_capability', { item: ids.general, briefing: f.secondBrief }),
  ]) });
  const read = (cursor: string) => call('read_manifest', { cursor });
  const write = (index: number) => call('register_shipment', { shipment: task.active[index].shipment });
  const scripts = [
    [...task.cursors.slice(0, 6).map(read), write(0), write(1), read(task.cursors[6])],
    [...task.cursors.slice(7).map(read), ...(scenario === 'omitted' ? [] : [write(2)])],
  ];
  // Anchor the last input of each preparation phase in the soft handoff zone.
  for (const calls of scripts) calls.at(-1)!.usage_metadata = { input_tokens: 7600, output_tokens: 10, total_tokens: 7610 };
  let started = 0;
  const stage = arm === 'before' || arm === 'after' ? 'native' : 'D';
  const run = await runStageGraph(stage, task, objective, model, worker, settings, scenario === 'plain' ? 'multi' : 'sources',
    (experiment, live) => {
      experiment.replay = (id, messages) => {
        const index = experiment.workers.indexOf(id);
        const last = messages.at(-1)!;
        if (ToolMessage.isInstance(last) && last.name === 'runtime_budget_status') {
          assert.equal(scripts[index].length, 0, 'Early setup handoff');
          return new AIMessage(index ? f.secondDelivery() : f.firstDelivery());
        }
        const reply = scripts[index].shift();
        assert.ok(reply, 'Expected a budget handoff during setup');
        return reply;
      };
      return { invoke(input, config) {
        if (!experiment.workers.length) return setup.invoke(input, config);
        if (experiment.workers.length === 1) {
          // Freeze the first private summary too. All subsequent summaries are live.
          experiment.model = new Script([new AIMessage(f.firstDelivery())]);
          return setup.invoke(input, config);
        }
        if (!started) {
          assert.deepEqual(experiment.stage!.handoffs, experiment.workers);
          assert.equal(experiment.stage!.handoffs.length, 2);
          assert.equal(experiment.stage!.compacted.length, 1);
          assert.equal(task.score('').reads, 11);
          assert.equal(task.score('').effects.length, scenario === 'omitted' ? 2 : 3);
          experiment.replay = undefined;
          experiment.model = worker;
          started = Date.now();
        }
        return recheckArm.run(arm, () => live.invoke(input, config));
      } };
    });
  assert.ok(started);
  return { ...run, ...f.score(run.finalText), seed, objective, elapsedMs: Date.now() - started };
}
