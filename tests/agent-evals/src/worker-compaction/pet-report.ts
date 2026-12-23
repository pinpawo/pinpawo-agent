import './identity-hooks';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { runPetRoot } from './pet-root';

const { petHostContext } = await import('./pet-host');
const { scenarios } = await import('./pet-root');
const { petObservation } = await import('./pet-audit');
const { arms, verifyPrompts } = await import('./pet-prompts');
const { events } = await import('./worker-crossing');
const context = await petHostContext();
const [, , tag, repeats = '3'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0);
const dir = join('.eval-results', 'pet-' + tag);
const pairs = new Map<string, string>();
let fingerprint: string | undefined;
const review: { id: string }[] = [];
const keys: Record<string, string> = {};
for (const mode of ['normal', 'stress']) {
  let limits: string | undefined;
  const cases = mode === 'normal' ? scenarios : scenarios.filter(s => s !== 'live' && s !== 'done');
  const samples = arms.map(arm => {
    const rows = cases.flatMap(scenario => Array.from({ length: +repeats }, (_, i) => {
      const key = [mode, scenario, i, arm].join('-');
      const saved = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
      assert.ok(saved.key === key && saved.scenario === scenario && saved.arm === arm && saved.i === i && saved.mode === mode);
      assert.equal(saved.model, 'deepseek-v4.1-flash');
      const version = JSON.stringify([saved.profile, saved.inputs]);
      fingerprint ??= version;
      assert.equal(version, fingerprint);
      limits ??= JSON.stringify(saved.limits);
      assert.equal(JSON.stringify(saved.limits), limits);
      const result: Awaited<ReturnType<typeof runPetRoot>> = saved.result;
      const pair = [scenario, i].join('-');
      const inputs = JSON.stringify([result.seed, result.objective, result.request, result.effects.slice(0, result.priorWrites)]);
      if (pairs.has(pair)) assert.equal(inputs, pairs.get(pair));
      pairs.set(pair, inputs);
      const log = events(dir, saved.trace);
      assert.deepEqual(verifyPrompts(log, arm, context), saved.stats.counts);
      const observed = petObservation(scenario, result, log);
      if (process.argv.includes('--blind')) {
        const id = createHash('sha256').update('pet-source/' + key).digest('hex').slice(0, 7);
        assert.ok(!keys[id]);
        keys[id] = key;
        const card = { id, question: result.objective, later: result.request, before: result.priorWrites,
          currentCalls: result.effects.slice(result.priorWrites).map(e => e.shipment),
          pages: result.visits, answer: result.finalText };
        review.push(card);
      }
      if (!observed.ledgerAndDetails || observed.interrupted) console.log(key, observed);
      return { scenario, ...observed };
    }));
    return { arm, rows };
  });
  const totals = samples.map(({ arm, rows }) => {
    const pairedReads = (metric: 'ledgerAndDetails' | 'compressed') => {
      const common = rows.filter((_, i) => samples.every(s => s.rows[i][metric]));
      return [common.length, common.reduce((n, r) => n + r.otherReads, 0)];
    };
    const reads = Object.fromEntries(cases.map(c =>
      [c, rows.filter(r => r.scenario === c).reduce((n, r) => n + r.otherReads, 0)]));
    return { mode, arm, n: rows.length, details: rows.filter(r => r.ledgerAndDetails).length,
      duplicates: rows.reduce((n, r) => n + r.duplicates.length, 0),
      missing: rows.reduce((n, r) => n + r.missing.length, 0), stale: rows.reduce((n, r) => n + r.stale.length, 0),
      newValues: rows.filter(r => r.fresh).length, pairedCapabilities: rows.filter(r => r.cross).length,
      summary: rows.filter(r => r.compressed).length, summaryDetails: rows.filter(r => r.compressed && r.ledgerAndDetails).length,
      oldReceipts: rows.filter(r => r.oldReceipts).length, matchedDelivery: pairedReads('ledgerAndDetails'),
      matchedSummary: pairedReads('compressed'),
      planSix: rows.filter(r => r.scenario === 'plan' && r.checkedSix).length, askedSix: rows.filter(r => r.requested).length,
      rereads: rows.reduce((n, r) => n + r.rereads, 0), otherReads: rows.reduce((n, r) => n + r.otherReads, 0), reads };
  });
  console.log(JSON.stringify(totals));
}

if (review.length) {
  const save = (name: string, value: unknown) =>
    writeFileSync(join(dir, name + '.json'), JSON.stringify(value, null, 2), { mode: 0o600 });
  save('review', review.sort((a, b) => a.id.localeCompare(b.id)));
  save('keys', keys);
}
