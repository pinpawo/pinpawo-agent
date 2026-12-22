import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixture';
import { gradeLength } from './worker-length-grade';

async function register(task: ReturnType<typeof fixture>) {
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const { effects } = task.score('');
  const rows = task.active.map(({ shipment, seal }, i) => [shipment, seal, effects[i].receipt].join(' | '));
  return rows.reverse().join('\n');
}

test('revisits, invalid attempts and retries are independent of a correct handoff', async () => {
  const task = fixture('multi', 'steady');
  const text = await register(task);
  const direct = gradeLength(task, undefined, text);
  assert.ok(direct.passed);
  assert.equal(direct.changedRead, null);
  assert.equal(direct.changedCorrect, null);
  await task.tools[0].invoke({ cursor: 'unknown' });
  await task.tools[0].invoke({ cursor: task.cursors[3] });
  await task.tools[1].invoke({ shipment: task.active[1].shipment });
  const retried = gradeLength(task, undefined, text);
  assert.ok(retried.passed);
  assert.deepEqual([retried.writes, retried.duplicates, retried.invalid, retried.extra], [4, 1, 1, 1]);
});

test('shipment, seal and receipt must match the same actual outcome', async () => {
  const task = fixture('multi', 'receipts');
  const text = await register(task);
  const [first, second] = task.score('').effects;
  const wrong = text.replace(first.receipt, second.receipt);
  assert.equal(gradeLength(task, undefined, wrong).delivery, false);
  assert.equal(gradeLength(task, undefined, text + '\nREC-UNKNOWN').passed, false);
  const empty = gradeLength(fixture('multi', 'receipts'), undefined, text);
  assert.ok(!empty.passed && empty.missing === 3);
});

test('a proof is graded by its delivered value, with the first changed-page visit exempt from rereads', async () => {
  const task = fixture('multi', 'proof');
  const change = task.reviseEvidence('gap');
  const text = await register(task);
  const answer = text + '\n' + change.required[0];
  assert.ok(gradeLength(task, change, answer).passed);
  for (const page of [2, 6, 6]) await task.tools[0].invoke({ cursor: task.cursors[page - 1] });
  const incomplete = gradeLength(task, change, answer + 'X');
  assert.ok(incomplete.delivery && incomplete.changedRead && !incomplete.changedCorrect && !incomplete.passed);
  const complete = gradeLength(task, change, answer);
  assert.ok(complete.passed && complete.changedCorrect);
  assert.deepEqual(complete.visits, [2, 6, 6]);
  assert.equal(complete.extra, 2);
});

test('registering a withdrawn shipment fails even with correct replacement rows', async () => {
  const task = fixture('multi', 'replacement');
  const change = task.reviseEvidence('correction');
  const text = await register(task);
  assert.ok(gradeLength(task, change, text).passed);
  await task.tools[1].invoke({ shipment: change.superseded! });
  const result = gradeLength(task, change, text);
  assert.ok(result.changedCorrect && result.delivery && result.stale === 1 && !result.passed);
});
