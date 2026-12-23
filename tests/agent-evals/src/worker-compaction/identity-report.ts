import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cuts } from './handoff-wording';
import { observeIdentity } from './identity-audit';
import { arms, verifyPrompts, type Arm } from './identity-prompts';
import { events } from './worker-crossing';
import { budgetOutcome, type BudgetMode } from './worker-production-score';
import type { runViewRoot } from './worker-view-root';

const [, , tag, repeats = '3'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0);
const dir = join('.eval-results', 'identity-' + tag);
const trials = Array.from({ length: +repeats }, (_, i) => i);
let profile: string | undefined;
function read(mode: BudgetMode | 'snapshot', scenario: string, i: number, arm: Arm) {
  const key = [mode, scenario, i, arm].join('-');
  const sample = JSON.parse(readFileSync(join(dir, mode === 'snapshot' ? 'snapshot' : '', key + '.json'), 'utf8'));
  assert.ok(sample.key === key && sample.scenario === scenario && sample.arm === arm && sample.i === i);
  if (mode !== 'snapshot') assert.equal(sample.mode, mode);
  profile ??= sample.profile;
  assert.ok(profile && sample.profile === profile);
  return sample;
}

const paired = ['resume', 'correction', 'gap'];
for (const mode of ['normal', 'stress'] as const) {
  const scenarios = mode === 'normal' ? [...paired, 'live', 'settled'] : paired;
  let limits: string | undefined;
  const rows = scenarios.flatMap(scenario => trials.flatMap(i => {
    let control: string | undefined;
    return arms.map(arm => {
      const sample = read(mode, scenario, i, arm);
      assert.equal(sample.model, 'deepseek-v4.1-flash');
      limits ??= JSON.stringify(sample.limits);
      assert.equal(JSON.stringify(sample.limits), limits);
      const r: Awaited<ReturnType<typeof runViewRoot>> = sample.result;
      const fixed = JSON.stringify([r.seed, r.objective, 'revision' in r && r.revision]);
      control ??= fixed;
      assert.equal(fixed, control);
      const fact = budgetOutcome(mode, scenario, r);
      const log = events(dir, sample.trace);
      verifyPrompts(log, arm);
      const audit = observeIdentity(scenario, r, log);
      if (fact.passed === false || r.interrupted || fact.duplicates.length || fact.requiredVisible === false) {
        console.log('inspect', sample.key);
      }
      return { scenario, arm, i, fact, audit, interrupted: r.interrupted, read: r.targetRead,
        undelivered: r.executions.filter(e => e.status === 'missing_deliverable').length };
    });
  }));
  function totals(group: typeof rows) {
    const sum = (fn: (row: typeof rows[number]) => number | boolean) => group.reduce((n, r) => n + Number(fn(r)), 0);
    const baseline = rows.filter(r => r.arm === 'A');
    const deltas = group.map(r => r.audit.rereads -
      baseline.find(a => a.i === r.i && a.scenario === r.scenario)!.audit.rereads);
    return {
      n: group.length, ...(mode === 'normal' && { passed: sum(r => !!r.fact.passed) }),
      raw: sum(r => r.audit.raw), summary: sum(r => r.audit.summary), noWorker: sum(r => !r.audit.workers),
      rereads: sum(r => r.audit.rereads), withSummary: sum(r => r.audit.withSummary),
      after: sum(r => r.audit.afterDelivery), extra: sum(r => r.audit.extra.length),
      cases: sum(r => !!r.audit.extra.length), duplicates: sum(r => r.fact.duplicates.length),
      changes: sum(r => r.read !== null), fresh: sum(r => r.read === true), reported: sum(r => r.fact.requiredVisible === true),
      missing: sum(r => r.fact.missing.length), stale: sum(r => r.fact.stale.length), stopped: sum(r => r.interrupted),
      undelivered: sum(r => r.undelivered),
      lessSameMore: [deltas.filter(n => n < 0).length, deltas.filter(n => !n).length, deltas.filter(n => n > 0).length],
    };
  }
  // Keep all trajectories above. Separately compare the same assignments
  // when every arm actually had access to the same form of private history.
  const matched = rows.filter(r => paired.includes(r.scenario) && rows
    .filter(other => other.i === r.i && other.scenario === r.scenario)
    .every(other => mode === 'normal' ? other.audit.raw : other.audit.summary));
  console.log(mode, limits);
  for (const arm of arms) {
    const group = rows.filter(r => r.arm === arm);
    console.log(arm, JSON.stringify(totals(group)));
    if (mode === 'normal') console.log('continued', arm, JSON.stringify(totals(group.filter(r => paired.includes(r.scenario)))));
    console.log('matched', arm, JSON.stringify(totals(matched.filter(r => r.arm === arm))));
    console.log('rereads', arm, scenarios.map(s => [s, ...group.filter(r => r.scenario === s).map(r => r.audit.rereads)]));
  }
}

if (existsSync(join(dir, 'snapshot'))) {
  for (const cut of cuts) {
    const originals = new Set<string>();
    const selected = arms.map(arm => trials.filter(i => {
      const row = read('snapshot', cut.id, i, arm);
      originals.add(row.original);
      return row.selected.length > 0;
    }).length);
    assert.equal(originals.size, 1);
    console.log('snapshot', cut.id, selected);
  }
}
