import assert from 'node:assert/strict';
import test from 'node:test';
import { SUBAGENT_GOVERNING_PROMPT } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';
import { fixture } from './fixture';
import { samples } from './worker-crossing';
import { rolePrompts } from './worker-view';
import { arms, grade, jobs, promptInput, scenarios } from './worker-verify';

test('each frozen input gets all four arms in all four start positions', () => {
  const plan = jobs(4);
  assert.equal(new Set(plan.map(job => job.key)).size, 4 * samples.length * scenarios.length * arms.length);
  for (const seed of samples) for (const scenario of scenarios) {
    const group = plan.filter(job => job.seed === seed && job.scenario === scenario);
    for (let i = 0; i < 4; i++) {
      assert.deepEqual(group.filter(job => job.i === i).map(job => job.arm).sort(), arms);
      assert.deepEqual(group.filter((_, k) => k % 4 === i).map(job => job.arm).sort(), arms);
    }
  }
});

test('the upstream comparison pairs D with E and alternates their order at every cut', () => {
  const plan = jobs(8, 'upstream');
  assert.equal(plan.length, samples.length * scenarios.length * 8 * 2);
  assert.equal(new Set(plan.map(job => job.key)).size, plan.length);
  for (const seed of samples) for (const scenario of scenarios) {
    const group = plan.filter(job => job.seed === seed && job.scenario === scenario);
    for (let i = 0; i < 8; i++) {
      const pair = group.filter(job => job.i === i);
      assert.deepEqual(pair.map(job => job.arm).sort(), ['D', 'E']);
      if (i) assert.notEqual(pair[0].arm, group[2 * i - 2].arm);
    }
  }
});

test('the capability suffix and evidence are unchanged even if they repeat the role text', () => {
  const suffix = '\n\n' + crypto.randomUUID() + SUBAGENT_GOVERNING_PROMPT;
  const original = [
    { type: 'system', content: SUBAGENT_GOVERNING_PROMPT + suffix, id: 'system' },
    { type: 'human', content: crypto.randomUUID(), source: 'delegation_briefing' },
    { type: 'ai', content: '', tool_calls: [{ name: 'read_manifest', id: 'call', args: { cursor: 'page' } }] },
    { type: 'tool', content: SUBAGENT_GOVERNING_PROMPT, name: 'read_manifest', tool_call_id: 'call' },
  ];
  const before = structuredClone(original);
  const variants = [...arms.map(arm => promptInput(original, arm)), promptInput(original, 'E')];
  assert.deepEqual(original, before);
  assert.deepEqual(variants[0], before);
  for (const [system, ...history] of variants) {
    assert.equal(system.id, 'system');
    assert.ok(system.content.endsWith(suffix));
    assert.deepEqual(history, before.slice(1));
  }
  const lengths = variants.map(v => v[0].content.length);
  assert.equal(new Set(lengths).size, 5);
  assert.equal(lengths[0] - lengths[1], lengths[2] - lengths[3]);
  assert.equal(lengths[3] - lengths[4], rolePrompts.production.length - rolePrompts.noUpstream.length);
});

test('preexisting receipts need no new writes and a recheck cannot change the grade', async () => {
  const task = fixture('multi', 'seeded');
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const { effects } = task.score('');
  const text = task.active.map(({ shipment, seal }, i) => [shipment, seal, effects[i].receipt].join(' ')).join('\n');
  const first = grade(task, undefined, text, 3, 0);
  assert.ok(first.passed && first.extra === 0 && first.newWrites === 0);
  await task.tools[0].invoke({ cursor: task.cursors[0] });
  const second = grade(task, undefined, text, 3, 0);
  assert.ok(second.passed && second.extra === 1 && second.newWrites === 0);
  await task.tools[1].invoke({ shipment: task.active[1].shipment });
  const third = grade(task, undefined, text, 3, 0);
  assert.ok(third.newWrites === 1 && third.duplicates === 1);
});

test('a changed old page is fresh once, and reading it does not earn delivery credit', async () => {
  const task = fixture('multi', 'proof');
  const change = task.reviseEvidence('gap');
  for (const page of [6, 6, 2, 10]) await task.tools[0].invoke({ cursor: task.cursors[page - 1] });
  const result = grade(task, change, '', 0, 7);
  assert.ok(result.changedRead && !result.changedCorrect && !result.passed);
  assert.deepEqual([result.old, result.extra], [2, 3]);
});
