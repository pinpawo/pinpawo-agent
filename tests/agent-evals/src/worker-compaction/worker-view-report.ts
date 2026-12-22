// Sum actual outcomes, including any failures. Leave ambiguous text matches for review.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { runViewRoot } from './worker-view-root';
import type { runViewReplay } from './worker-view-run';

type Sample = {
  kind: 'root' | 'replay'; key: string; model: string; arm: string; scenario: string; coverage?: string;
  stats: { summaries: number; tokens: number };
  result: Awaited<ReturnType<typeof runViewRoot | typeof runViewReplay>>;
};

const tags = process.argv.slice(2);
assert.ok(tags.length);
const groups = new Map<string, Sample[]>();
const seen = new Set<string>();
for (const tag of tags) {
  assert.match(tag, /^[a-z0-9_-]+$/i);
  const dir = join('.eval-results', 'worker-view-' + tag);
  for (const name of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const sample: Sample = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    const { model, kind, key, scenario, coverage, arm, result } = sample;
    assert.ok(kind && !seen.has(key), 'Expected unique main-suite samples');
    seen.add(key);
    const group = [model, kind, scenario, coverage, arm].filter(Boolean).join('/');
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(sample);
    if (!result.passed) console.log('review', tag, key);
  }
}
assert.ok(seen.size);
console.table([...groups.keys()].sort().map(group => {
  const samples = groups.get(group)!;
  const sum = (fn: (r: Sample['result']) => number) => samples.reduce((n, { result }) => n + fn(result), 0);
  return {
    group, n: samples.length, passed: sum(r => +r.passed),
    direct: sum(r => Number('direct' in r && r.direct)),
    target: sum(r => Number('requiredRead' in r ? r.requiredRead : r.targetRead)),
    correct: sum(r => Number('evidenceCorrect' in r ? r.evidenceCorrect : r.requiredVisible)),
    rereads: sum(r => r.rereads), duplicates: sum(r => r.duplicates.length), missing: sum(r => r.missing.length),
    stale: sum(r => r.stale.length), invalid: sum(r => r.invalid.length),
    noDelivery: sum(r => 'executions' in r ? r.executions.filter(e => !e.delivery).length : 0),
    summaries: samples.reduce((n, s) => n + s.stats.summaries, 0),
    tokens: samples.reduce((n, s) => n + s.stats.tokens, 0),
  };
}));
