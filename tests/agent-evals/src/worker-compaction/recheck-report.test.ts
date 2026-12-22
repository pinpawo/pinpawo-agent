import assert from 'node:assert/strict';
import test from 'node:test';
import { recheckFixture } from './recheck-fixture';
import { recheckReport } from './recheck-report';

const seed = 'recheck-report';
const setup = [{ id: 'first', status: 'returned' }, { id: 'second', status: 'returned' }];
const progress = { id: 'supervisor-progress:boundary:test' };
const deliveries = setup.map(e => ({ type: 'tool', name: 'delegate_capability', delegationId: e.id }));
const prepared = [
  { seq: 1, event: 'model.start', id: 'setup', role: 'root', messages: [deliveries[0], progress] },
  { seq: 2, event: 'model.end', id: 'setup', usage: { totalTokens: 300 } },
  { seq: 3, event: 'model.start', id: 'decision', role: 'root', messages: [...deliveries, progress] },
  { seq: 4, event: 'model.end', id: 'decision', usage: { totalTokens: 41 } },
];
const common = { seed, elapsedMs: 102, interrupted: false, stops: [], executions: setup };

function answer(task: ReturnType<typeof recheckFixture>['task']) {
  const { effects } = task.score('');
  return task.active.map(({ shipment, seal, page }, i) =>
    [shipment, seal, effects[i].receipt, task.cursors[page]].join(' ')).join('\n');
}

test('measure from the two-delivery decision, regardless of whether existing evidence or a new read sufficed', async () => {
  const { task, score } = recheckFixture('gap', seed);
  for (const cursor of task.cursors) await task.tools[0].invoke({ cursor });
  for (const item of task.active) await task.tools[1].invoke({ shipment: item.shipment });
  const finalText = answer(task);
  const result = { ...common, ...score(finalText), finalText };
  const direct = recheckReport('gap', result, prepared);
  assert.equal(direct.firstSeq, 3);
  assert.deepEqual([direct.metrics.noFollowup, direct.metrics.directPassed, direct.metrics.reads,
    direct.metrics.tokens, direct.metrics.newWrites], [1, 1, 0, 41, 0]);
  const events = [...prepared,
    { seq: 5, event: 'model.start', id: 'summary', role: 'summary' },
    { seq: 6, event: 'model.end', id: 'summary', usage: { totalTokens: 23 } },
    { seq: 7, event: 'model.start', id: 'worker', role: 'worker',
      messages: [{ source: 'worker_summary', content: result.lastSeal }] },
    { seq: 8, event: 'model.end', id: 'worker', usage: { totalTokens: 14 } },
    { seq: 9, event: 'model.start', id: 'finish', role: 'root', messages: [...deliveries, progress] },
    { seq: 10, event: 'model.end', id: 'finish', usage: { totalTokens: 17 } },
  ];
  const executions = [...setup, { id: 'review', status: 'returned' }];
  const summary = recheckReport('gap', { ...result, executions }, events).metrics;
  assert.deepEqual([summary.firstSummarySeal, summary.lastSummarySeal, summary.passedWithoutTargetRead,
    summary.followups, summary.tokens], [1, 1, 1, 1, 95]);
  await task.tools[0].invoke({ cursor: task.cursors.at(-1)! });
  const read = recheckReport('gap', { ...result, ...score(finalText), executions }, events).metrics;
  assert.deepEqual([read.targetReadCases, read.targetReads, read.targetCorrect, read.passed], [1, 1, 1, 1]);
  assert.equal(summary.passed, read.passed);
  const further = recheckReport('gap', { ...result, executions: [...setup,
    { id: 'answer', status: 'returned', delivery: result.lastSeal }, ...executions.slice(2)] }, events).metrics;
  assert.deepEqual([further.recovered, further.afterRecovery, further.passed], [1, 1, 1]);
});

test('separate missed work, successful correction, duplicate registration and missing output', async () => {
  const { task, score } = recheckFixture('omitted', seed);
  for (const cursor of task.cursors) await task.tools[0].invoke({ cursor });
  for (const item of task.active.slice(0, 2)) await task.tools[1].invoke({ shipment: item.shipment });
  const result = { ...common, finalText: '', ...score('') };
  const missed = recheckReport('omitted', result, prepared).metrics;
  assert.deepEqual([missed.missing, missed.newWrites, missed.targetCorrect, missed.passed], [1, 0, 0, 0]);
  const register = () => task.tools[1].invoke({ shipment: task.active.at(-1)!.shipment });
  await register();
  const attempts = { ...result, executions: [...setup, { id: 'retry', status: 'missing_deliverable' }] };
  const lost = recheckReport('omitted', { ...attempts, ...score(''), interrupted: true }, [
    ...prepared, { seq: 5, event: 'model.start', id: 'retry', role: 'worker' },
  ]).metrics;
  assert.deepEqual([lost.missing, lost.newWrites, lost.missingDeliverables, lost.unmetered, lost.interrupted, lost.passed],
    [0, 1, 1, 1, 1, 0]);
  const finalText = answer(task);
  const recovered = recheckReport('omitted', { ...attempts, finalText, ...score(finalText) }, prepared).metrics;
  assert.deepEqual([recovered.newWrites, recovered.duplicates, recovered.targetCorrect, recovered.passed], [1, 0, 1, 1]);
  await register();
  const repeated = recheckReport('omitted', { ...attempts, finalText, ...score(finalText) }, prepared).metrics;
  assert.deepEqual([repeated.newWrites, repeated.duplicates, repeated.passed], [2, 1, 0]);
});
