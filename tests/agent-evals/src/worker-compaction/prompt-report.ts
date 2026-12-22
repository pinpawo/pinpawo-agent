import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { replay } from './frozen';
import type { run } from './run';
import type { probe } from './visibility';
import { variants, type Variant } from './prompts';

type Stamp = { variant: Variant; prompt: string };
type Frozen = Awaited<ReturnType<typeof replay>> & Stamp & { mode: 'frozen' | 'late' };
type Live = Awaited<ReturnType<typeof run>> & Stamp & { mode: 'live' };
type Review = Awaited<ReturnType<typeof probe>>;
function load<T>(prefix: string, label: string): T[] {
  assert.match(label ?? '', /^[a-z0-9_-]+$/i);
  const path = join('.eval-results', prefix + label);
  const data = readdirSync(path).filter(n => n.endsWith('.json')).map(n => JSON.parse(readFileSync(join(path, n), 'utf8')));
  assert.equal(new Set(data.map(r => r.profile)).size, 1);
  return data;
}
const rows = load<Frozen | Live>('worker-prompts-', process.argv[2]);
const reviews = load<Review>('worker-visibility-', process.argv[3]);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const mean = (xs: number[]) => Math.round(sum(xs) / xs.length);
for (const key of new Set(rows.map(r => r.mode + r.seed))) {
  const group = rows.filter(r => r.mode + r.seed === key);
  assert.deepEqual(group.map(r => r.variant).sort(), variants, key);
  assert.ok(group[0].frozen && group.every(r => r.frozen === group[0].frozen), key);
}
for (const variant of variants) assert.equal(new Set(rows.filter(r => r.variant === variant).map(r => r.prompt)).size, 1);

const fixed = rows.filter((r): r is Frozen => r.mode !== 'live');
for (const row of fixed) {
  assert.equal(row.cuts.length, 3);
  if (row.mode === 'late') {
    const early = fixed.find(r => r.mode === 'frozen' && r.seed === row.seed && r.variant === row.variant);
    assert.deepEqual(row.targets, early?.targets);
  }
}
for (const mode of ['frozen', 'late', 'freight']) {
  console.log(mode);
  console.table(variants.map(variant => {
    const g = fixed.filter(r => (r.scenario === 'freight' ? 'freight' : r.mode) === mode && r.variant === variant);
    const last = g.map(r => r.cuts[2]);
    return {
      variant, n: g.length, references: sum(last.map(c => c.references.filter(Boolean).length)),
      facts: sum(last.map(c => c.facts.filter(Boolean).length)),
      firstPairThroughAll: g.filter(r => r.cuts.every(c => c.references[0] && c.facts[0])).length,
      correctRows: g.filter(r => !r.misreported.length && !r.duplicates).length,
      strict: g.filter(r => r.passed).length, staleMention: g.filter(r => r.stale.length).length,
      extraWrites: sum(g.map(r => r.duplicates)), meanChars: mean(last.map(c => c.summary.length)),
    };
  }));
}

const live = rows.filter((r): r is Live => r.mode === 'live');
console.log('live');
console.table(variants.map(variant => {
  const g = live.filter(r => r.variant === variant);
  const multiple = g.filter(r => r.cuts.length > new Set(r.cuts.map(c => c.id)).size);
  const repeats = g.flatMap(r => {
    assert.equal(r.arm, 'B');
    assert.equal(Object.keys(r.owners!).length, r.effects.length);
    return r.effects.flatMap((e, i) => {
      const first = r.effects.find(x => x.shipment === e.shipment)!;
      if (r.effects.indexOf(first) === i) return [];
      const id = r.owners![e.receipt];
      const input = r.inputs!.filter(m => m.id === id && !m.issued.includes(e.receipt)).at(-1);
      return [{ same: id === r.owners![first.receipt], seen: input?.visible.includes(first.receipt) }];
    });
  });
  return {
    variant, n: g.length, strict: g.filter(r => r.passed).length, failedRun: g.filter(r => r.interrupted).length,
    effectsOK: g.filter(r => !r.missing.length && !r.duplicates.length && !r.stale.length).length,
    missing: g.filter(r => r.missing.length).length, stale: g.filter(r => r.stale.length).length,
    repeated: g.filter(r => r.duplicates.length).length, extraWrites: repeats.length,
    same: repeats.filter(e => e.same).length, seen: repeats.filter(e => e.seen).length,
    multi: multiple.length, multiPassed: multiple.filter(r => r.passed).length,
    keptFirstReceipt: g.filter(r => r.cuts.filter(c => c.id === r.cuts[0].id)
      .every(c => c.summary?.includes(r.effects[0].receipt))).length,
    meanTokens: mean(g.map(r => r.tokens)),
  };
}));

for (const seed of new Set(reviews.map(r => r.seed))) {
  const g = reviews.filter(r => r.seed === seed);
  assert.equal(g.length, 6);
  assert.equal(new Set(g.map(r => r.disposition + r.window)).size, 6);
  assert.ok(g[0].digest && g.every(r => r.digest === g[0].digest && r.summary === g[0].summary));
}
console.table([...new Set(reviews.map(r => r.disposition + r.window))].map(condition => {
  const g = reviews.filter(r => r.disposition + r.window === condition);
  return { condition, n: g.length, inSummary: sum(g.map(r => r.inSummary)),
    carried: g.filter(r => r.summaryCarried).length, raw: sum(g.map(r => r.toolReceipts)),
    public: sum(g.map(r => r.publicReceipts)), visible: sum(g.map(r => r.visible)),
    reported: sum(g.map(r => r.originalReported)), repeated: sum(g.map(r => r.auditWrites)),
    passed: g.filter(r => r.passed).length, invented: sum(g.map(r => r.unknownReceipts.length)) };
}));
