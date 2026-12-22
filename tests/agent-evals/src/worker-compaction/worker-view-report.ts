// Sum actual outcomes, including any failures. Leave ambiguous text matches for review.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { runViewRoot } from './worker-view-root';
import type { runViewReplay } from './worker-view-run';
import type { runRoleScope } from './worker-role-scope';

type Sample = {
  kind: 'root' | 'replay' | 'scope'; key: string; model: string; arm: string; scenario: string; coverage?: string;
  mode?: 'normal' | 'stress'; profile?: string; limits?: Record<string, number>;
  stats: { summaries: number; tokens: number };
  result: Awaited<ReturnType<typeof runViewRoot | typeof runViewReplay | typeof runRoleScope>>;
};

const tags = process.argv.slice(2);
assert.ok(tags.length);
const groups = new Map<string, Sample[]>();
const seen = new Set<string>();
let cohort: string | undefined;
for (const tag of tags) {
  assert.match(tag, /^[a-z0-9_-]+$/i);
  const dir = join('.eval-results', 'worker-view-' + tag);
  for (const name of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const sample: Sample = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    const { model, kind, key, scenario, coverage, arm, result } = sample;
    const current = sample.mode ? JSON.stringify([sample.mode, sample.profile, sample.limits]) : 'legacy';
    cohort ??= current;
    assert.equal(current, cohort, 'Report different profiles and budgets separately');
    assert.ok(kind && !seen.has(key), 'Expected unique main-suite samples');
    seen.add(key);
    const group = [model, kind, sample.mode, scenario, coverage, arm].filter(Boolean).join('/');
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(sample);
    if (!result.passed) console.log('review', tag, key);
    // A correct final ledger can hide a write made by a read-only branch.
    // Review its actual assignment locally, including writes without a delivery.
    if (process.env.REVIEW_ROOT_WRITES === '1' && 'executions' in result) {
      const start = 'priorWrites' in result ? result.priorWrites : 0;
      for (const { shipment, receipt } of result.effects.slice(start)) {
        const owner = result.executions.find(e => e.id === result.owners?.[receipt]);
        assert.ok(owner, 'Missing write owner for ' + key);
        console.log('write', key, shipment, owner.id, owner.status, owner.task, owner.briefing);
      }
    }
  }
}
assert.ok(seen.size);
console.table([...groups.keys()].sort().map(group => {
  const samples = groups.get(group)!;
  const sum = (fn: (r: Sample['result']) => number) => samples.reduce((n, { result }) => n + fn(result), 0);
  return {
    group, n: samples.length, passed: sum(r => +r.passed),
    direct: sum(r => Number('direct' in r && r.direct)),
    target: sum(r => Number('requiredRead' in r ? r.requiredRead : 'targetRead' in r ? r.targetRead : !!r.targetReads)),
    correct: sum(r => Number('evidenceCorrect' in r ? r.evidenceCorrect : r.requiredVisible)),
    outside: sum(r => Number('outOfScope' in r && r.outOfScope.length > 0)),
    extraWrites: sum(r => 'outOfScope' in r ? r.outOfScope.length : 0),
    rereadCases: sum(r => Number(r.rereads > 0)),
    rereads: sum(r => r.rereads), duplicates: sum(r => r.duplicates.length), missing: sum(r => r.missing.length),
    stale: sum(r => 'stale' in r ? r.stale.length : 0), invalid: sum(r => r.invalid.length),
    noDispatch: sum(r => Number('executions' in r && r.executions.length === 0)),
    noDelivery: sum(r => 'executions' in r ? r.executions.filter(e => !e.delivery).length : 0),
    summaries: samples.reduce((n, s) => n + s.stats.summaries, 0),
    tokens: samples.reduce((n, s) => n + s.stats.tokens, 0),
  };
}));
