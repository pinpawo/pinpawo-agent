import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import './eval';
const { Script, call } = await import('../queue-root-fixture');
const { isDelegationBriefingMessage } = await import('../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing');
const { rollingCase } = await import('./brief');
const { probeCarry } = await import('./carry-replay');
const { fixture } = await import('./fixture');

const seed = 'worker-rolling';
const task = fixture('multi', seed);
for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
const issued = task.score('').effects;
const rows = task.active.map(({ shipment, seal }, i) => [shipment, seal, issued[i].receipt].join(' '));
const partial = rows.slice(0, 2).join('\n');
const complete = rows.join('\n');
const sees = (input: BaseMessage[], value: string) => input.some(m => m.text.includes(value));
const handoff = (m: BaseMessage) => m.additional_kwargs.lc_source === 'worker_handoff';

async function sample(arm: string, scenario: string, replies: (string | AIMessage)[]) {
  const { base, brief, twoCuts, template } = rollingCase(arm, scenario);
  assert.equal(base, 'late');
  const model = new Script(replies.map(r => typeof r === 'string' ? new AIMessage(r) : r));
  const result = await probeCarry(seed, base, 'plain', model, {}, 13000, template,
    { arm: 'F', brief, twoCuts, askAttribution: scenario === 'late' });
  return { inputs: model.inputs, brief, result };
}

test('B updates one Worker record across a late write and two further cuts', async () => {
  for (const recheck of [false, true]) {
    const markers = Array.from({ length: 4 }, () => randomUUID());
    const summaries = markers.map((id, i) => id + '\n' + (i ? complete : partial));
    const { inputs, result } = await sample('B', 'late', [
      ...summaries, ...(recheck ? [call('read_manifest', { cursor: task.cursors[3] })] : []), complete,
    ]);
    assert.ok(result.passed);
    assert.equal(result.nextWrites, 0);
    assert.equal(result.nextReads, 10 + Number(recheck));
    assert.equal(inputs.length, 5 + Number(recheck));
    const [initial, refresh, current, , decision] = inputs;
    const oldTask = initial.find(isDelegationBriefingMessage)!.text;
    const newTask = current.find(isDelegationBriefingMessage)!.text;
    assert.notEqual(oldTask, newTask);
    assert.equal(initial[0].text, refresh[0].text);
    for (const [i, input] of inputs.entries()) {
      assert.deepEqual(input.filter(isDelegationBriefingMessage).map(m => m.text), [i < 2 ? oldTask : newTask]);
      assert.ok(input.some(m => m.type === 'system') && sees(input, task.objective));
      assert.ok(!input.some(handoff));
      const latest = markers.slice(0, i).slice(-1);
      assert.deepEqual(input.flatMap(m => markers.filter(id => m.text.includes(id))), latest);
      assert.equal(sees(input, issued[2].receipt), i > 0);
    }
    assert.ok(!decision.some(m => m.type === 'tool' || (AIMessage.isInstance(m) && m.tool_calls?.length)));
  }
});

test('damaged refresh loses the late receipt in all arms, only A and C have a separate handoff', async () => {
  const digests = new Set<string>();
  for (const arm of ['A', 'B', 'C']) {
    const id = randomUUID();
    const { inputs, brief, result } = await sample(arm, 'lateRefresh', [
      ...(arm === 'B' ? [] : [id + '\n' + partial]), partial, complete, partial,
    ]);
    const [refresh, decision] = inputs.slice(-2);
    digests.add(result.digest!);
    assert.deepEqual(result.effects, issued);
    assert.equal(result.passed, false);
    assert.equal(result.visible, arm === 'B' ? 0 : 2);
    assert.ok(inputs.slice(0, -2).every(input => !sees(input, issued[2].receipt)));
    assert.ok(sees(refresh, issued[2].receipt) && !sees(refresh, id));
    assert.ok(sees(decision, brief.replacement!) && !sees(decision, issued[2].receipt));
    assert.equal(sees(decision.filter(handoff), id), arm !== 'B');
  }
  assert.equal(digests.size, 1);
});
