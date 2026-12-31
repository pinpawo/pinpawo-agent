import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import './eval';
const { Script, call } = await import('../queue-root-fixture');
const { getAgentMessageLane, getAgentMessageDelegationId } = await import('../../../../packages/pet-agent/src/agent/messages');
const { isDelegationBriefingMessage } = await import('../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing');
const { fixture } = await import('./fixture');
const { runStage } = await import('./stage');

const seed = 'worker-stages';
const task = fixture('multi', seed);
for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
const issued = task.score('').effects;
const rows = task.active.map(({ shipment, seal }, i) => [shipment, seal, issued[i].receipt].join(' '));
const answer = rows.join('\n');
const limits = { window: 20000, reserve: 0, timeout: 30000 };
const sees = (input: BaseMessage[], value: string) => input.some(m => m.text.includes(value));
const tool = (name: string) => (m: BaseMessage) => ToolMessage.isInstance(m) && m.name === name;
const plan = (objective: string) => call('update_plan', { add: [{ capability: 'general', objective }] });

function register(i: number, handoff = true) {
  const message = call('register_shipment', { shipment: task.active[i].shipment });
  if (handoff) message.usage_metadata = { input_tokens: 17500, output_tokens: 10, total_tokens: 17510 };
  return message;
}

for (const arm of ['C', 'D'] as const) {
  test(arm + ' publishes each stage before compressing private evidence for the same item', async () => {
    const objective = randomUUID();
    const revised = arm === 'D' ? randomUUID() : objective;
    const briefs = [randomUUID(), randomUUID(), randomUUID()];
    const notes = [randomUUID(), randomUUID()];
    const worker = new Script([
      register(0), new AIMessage(rows[0]), new AIMessage(notes[0]),
      register(1), new AIMessage(rows[1]), new AIMessage(notes[1]),
      register(2, false), new AIMessage(rows[2]),
    ]);
    const supervisor = new Script([
      plan(objective),
      ids => call('delegate_capability', { item: ids.general, briefing: briefs[0] }),
      ids => {
        assert.equal(worker.inputs.length, 2);
        return call('delegate_capability', { item: ids.general, briefing: briefs[1] });
      },
      ids => {
        assert.equal(worker.inputs.length, 5);
        return arm === 'D' ? call('update_plan', { update: [{ id: ids.general, objective: revised }] })
          : call('delegate_capability', { item: ids.general, briefing: briefs[2] });
      },
      ...(arm === 'D' ? [(ids: Record<string, string>) =>
        call('delegate_capability', { item: ids.general, briefing: briefs[2] })] : []),
      new AIMessage(answer),
    ]);
    const result = await runStage(arm, 'multi', seed, supervisor, worker, limits);
    assert.ok(result.passed);
    assert.deepEqual(result.effects, issued);
    assert.deepEqual(result.executions.map(e => e.delivery), rows);
    assert.deepEqual(result.executions.map(e => e.task), [objective, objective, revised]);
    assert.deepEqual(result.executions.map(e => e.briefing), briefs);
    assert.equal(new Set(result.executions.map(e => e.item)).size, 1);
    const ids = result.executions.map(e => e.id);
    assert.equal(new Set(ids).size, 3);
    assert.deepEqual(result.thresholds, ids.slice(0, 2));
    assert.deepEqual(result.compacted, ids.slice(0, 2));
    for (const [i, note] of notes.entries()) {
      const [handoff, summary, next] = worker.inputs.slice(3 * i + 1);
      assert.ok(handoff.some(tool('runtime_budget_status')));
      const batch = supervisor.inputs[i + 2].filter(m => getAgentMessageDelegationId(m) === ids[i]);
      assert.equal(batch.filter(tool('delegate_capability')).length, 1);
      assert.deepEqual(batch.filter(m => getAgentMessageLane(m) === 'evidence').map(m => m.text), [rows[i]]);
      assert.ok(!supervisor.inputs.some(input => sees(input, note) || input.some(tool('register_shipment'))));
      assert.ok(sees(summary.filter(tool('register_shipment')), issued[i].receipt));
      assert.ok(sees(summary.filter(isDelegationBriefingMessage), briefs[i]));
      assert.ok(!sees(summary, briefs[i + 1]));
      if (i) assert.ok(sees(summary, notes[i - 1]));
      assert.ok(sees(next.filter(isDelegationBriefingMessage), briefs[i + 1]));
      assert.deepEqual(notes.filter(id => sees(next, id)), [note]);
      assert.ok(!next.some(tool('register_shipment')) && !next.some(tool('runtime_budget_status')));
      assert.ok(!sees(next, summary.at(-1)!.text));
      for (const { receipt } of issued.slice(0, i + 1)) {
        assert.ok(sees(next.filter(tool('delegate_capability')), receipt));
      }
    }
  });
}

test('a final answer from the staged results requires no further dispatch or private compression', async () => {
  const supervisor = new Script([plan(randomUUID()), ids => call('delegate_capability', { item: ids.general }),
    new AIMessage(answer)]);
  const worker = new Script([register(0, false), register(1, false), register(2), new AIMessage(answer)]);
  const result = await runStage('D', 'multi', seed, supervisor, worker, limits);
  assert.ok(result.passed);
  assert.equal(result.executions.length, 1);
  assert.deepEqual(result.thresholds, [result.executions[0].id]);
  assert.deepEqual(result.compacted, []);
});
