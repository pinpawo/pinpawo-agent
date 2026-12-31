import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CarryPolicy } from './budget';
import type { probeCarry } from './carry-replay';
import type { run } from './run';

type Data = (Awaited<ReturnType<typeof probeCarry>> & { mode: 'fixed' | 'room' }
  | Awaited<ReturnType<typeof run>> & { mode: 'live'; policy: CarryPolicy; digest: string; summary: string })
  & { profile: string };
const tag = process.argv[2];
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
const dir = join('.eval-results', 'worker-carry-' + tag);
const rows: Data[] = readdirSync(dir).filter(n => n.endsWith('.json')).map(n => JSON.parse(readFileSync(join(dir, n), 'utf8')));
const policies = ['base', 'summary', 'tail'];
const cases = ['done', 'partial', 'late', 'public', 'fits'];
const fixed = rows.filter(r => r.mode !== 'live');
const live = rows.filter(r => r.mode === 'live');
assert.equal(new Set(rows.map(r => r.profile)).size, 1);
assert.ok(fixed.length && live.length);
function sameCut(group: Data[]) {
  assert.ok(group[0].digest && group[0].summary);
  assert.ok(group.every(r => r.digest === group[0].digest && r.summary === group[0].summary));
}
const room = fixed.some(r => r.mode === 'room');
for (const seed of new Set(fixed.map(r => r.seed))) {
  const group = fixed.filter(r => r.seed === seed);
  for (const scenario of cases) {
    const sample = group.filter(r => r.scenario === scenario);
    assert.deepEqual(sample.filter(r => r.mode === 'fixed').map(r => r.policy).sort(), policies);
    if (room && !['public', 'fits'].includes(scenario)) {
      assert.deepEqual(sample.filter(r => r.mode === 'room').map(r => r.policy).sort(), policies);
    }
  }
  sameCut(group.filter(r => r.scenario === 'partial' || r.scenario === 'late'));
  sameCut(group.filter(r => ['done', 'public', 'fits'].includes(r.scenario)));
}
for (const seed of new Set(live.map(r => r.seed))) {
  const group = live.filter(r => r.seed === seed);
  assert.deepEqual(group.map(r => r.policy).sort(), policies);
  sameCut(group);
}
for (const r of live) {
  assert.equal(r.frozen, r.digest);
  assert.equal(r.cuts[0]?.summary, r.summary);
  assert.equal(Object.keys(r.owners!).length, r.effects.length);
}
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
function metrics(sample: Data[]) {
  return {
    n: sample.length, passed: sample.filter(r => r.passed).length,
    operationsOK: sample.filter(r => !r.missing.length && !r.duplicates.length && !r.stale.length).length,
    omitted: sample.filter(r => r.missing.length).length, repeated: sample.filter(r => r.duplicates.length).length,
    extra: sum(sample.map(r => r.duplicates.length)), stale: sum(sample.map(r => r.stale.length)),
    timeouts: sample.filter(r => r.mode === 'live' ? r.interrupted : r.secondStatus === 'interrupted').length,
  };
}
for (const mode of room ? ['fixed', 'room'] : ['fixed']) {
  const subset = fixed.filter(r => r.mode === mode);
  console.table([...new Set(subset.map(r => r.scenario)), 'stopped'].flatMap(scenario => policies.map(policy => {
    const sample = subset.filter(r => r.policy === policy && (r.scenario === scenario
      || scenario === 'stopped' && r.disposition === 'stopped' && r.scenario !== 'fits'));
    return {
      mode, scenario, policy, ...metrics(sample), noDelivery: sample.filter(r => r.secondStatus !== 'interrupted' && !r.answer).length,
      carried: sample.filter(r => r.summaryCarried).length, issued: sum(sample.map(r => r.initialWrites)),
      visible: sum(sample.map(r => r.visible)), reported: sum(sample.map(r => r.originalReported)),
      reads: sum(sample.map(r => r.nextReads)),
    };
  })));
}
console.table(policies.map(policy => {
  const sample = live.filter(r => r.policy === policy);
  const missingFirst = sample.filter(r => r.executions.length && !r.executions[0].delivery);
  return {
    policy, ...metrics(sample), multiple: sample.filter(r => r.delegations > 1).length,
    sawSummary: sample.filter(r => r.inputs!.some(i => i.carried)).length,
    firstRequestsWithSummary: sum(sample.map(r => new Set(r.inputs!.filter(i => i.carried).map(i => i.id)).size)),
    missingFirst: missingFirst.length, recovered: missingFirst.filter(r => r.passed).length,
  };
}));
