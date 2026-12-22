import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture } from './fixture';
import { budgetOutcome } from './worker-production-score';

function completed(scenario: 'live' | 'gap' | 'correction') {
  const seed = scenario + '-0';
  const task = fixture('multi', seed);
  const update = scenario === 'live' ? null : task.reviseEvidence(scenario);
  const effects = task.active.map(({ shipment }, i) => ({ shipment, receipt: 'REC-' + i }));
  const rows = task.active.map(({ shipment, seal }, i) => [shipment, seal, effects[i].receipt].join(' '));
  if (scenario === 'gap') rows.push(update!.required[0]);
  return { seed, effects, finalText: rows.join('\n') };
}

test('normal scoring depends on the delivered facts even after a missed handoff or a different route', () => {
  const result = completed('gap');
  const recovered = { ...result, passed: false, targetRead: false, rereads: 10, summaries: 2,
    executions: [{ status: 'missing_deliverable' }, { status: 'returned' }] };
  const direct = { ...result, executions: [], rereads: 0 };
  const score = budgetOutcome('normal', 'gap', recovered);
  assert.equal(score.passed, true);
  assert.deepEqual(score, budgetOutcome('normal', 'gap', direct));
  const noProof = { ...result, passed: true, targetRead: true, finalText: result.finalText.split('\n').slice(0, 3).join('\n') };
  assert.equal(budgetOutcome('normal', 'gap', noProof).passed, false);
});

test('normal scoring checks actual registrations and contradictory delivery rows across scenarios', () => {
  for (const scenario of ['live', 'correction'] as const) {
    const r = completed(scenario);
    assert.equal(budgetOutcome('normal', scenario, r).passed, true);
    assert.equal(budgetOutcome('normal', scenario, { ...r, effects: r.effects.slice(1) }).passed, false);
    const extra = r.finalText.split('\n')[0].replace('REC-0', 'REC-1');
    assert.equal(budgetOutcome('normal', scenario, { ...r, finalText: r.finalText + '\n' + extra }).passed, false);
  }
  const old = completed('live');
  assert.equal(budgetOutcome('normal', 'correction', old).passed, false);
});

test('stress records retain observations and never publish a verdict, including archived scores', () => {
  const complete = completed('live');
  for (const passed of [true, false]) {
    const effects = passed ? complete.effects : [...complete.effects, { ...complete.effects[0], receipt: 'REC-EXTRA' }];
    const raw = { ...complete, effects, passed };
    const saved = JSON.parse(JSON.stringify({ ...raw, ...budgetOutcome('stress', 'live', raw) }));
    assert.ok(!('passed' in saved));
    assert.equal(saved.duplicates.length, passed ? 0 : 1);
    assert.equal(budgetOutcome('normal', 'live', raw).passed, passed);
  }
});
