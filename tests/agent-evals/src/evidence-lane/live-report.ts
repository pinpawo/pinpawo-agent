// Offline semantic review. Keep the blind cards and their key in the private
// run directory. A valid receipt row can still be followed by a false claim.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { petCase, type runPetRoot } from '../worker-compaction/pet-root';
import { petOutcome } from '../worker-compaction/pet-audit';

const [, , tag, review] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
const dir = join('.eval-results', 'lane-' + tag);
// Historical sets have A/B. New sets must include both snapshot arms.
const files = readdirSync(dir).filter(f => /^(live|correction|gap)-\d+-[ABCD]\.json$/.test(f));
const arms = files.some(f => /-[CD]\.json$/.test(f)) ? ['A', 'B', 'C', 'D'] : ['A', 'B'];
const scenarios = ['live', 'correction', 'gap'] as const;
const repeats = files.length
  / (scenarios.length * arms.length);
assert.ok(Number.isInteger(repeats) && repeats > 0, 'Incomplete comparison');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
let config: string | undefined;
const rows = scenarios.flatMap(scenario => Array.from({ length: repeats }, (_, i) => {
  let pair: string | undefined;
  return arms.map(arm => {
    const key = [scenario, i, arm].join('-');
    const row = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
    assert.deepEqual([row.key, row.model], [key, 'deepseek-v4.1-flash']);
    const fingerprint = JSON.stringify([row.profile, row.normal, row.inputs]);
    config ??= fingerprint;
    assert.equal(config, fingerprint);
    const result: Awaited<ReturnType<typeof runPetRoot>> = row.result;
    const { seed, objective, request, effects, priorWrites, required, finalText } = result;
    const prior = effects.slice(0, priorWrites);
    const facts = JSON.stringify([seed, objective, request, prior, required]);
    pair ??= facts;
    assert.equal(pair, facts);
    const { progress, findings } = petCase(scenario, seed);
    const id = hash(tag + '/' + key).slice(0, 12);
    const card = { id, scenario, objective, request, ...(scenario !== 'live' && { progress, findings }),
      prior, current: effects.slice(priorWrites), required, answer: finalText };
    return { key, arm, card, delivered: petOutcome(scenario, result).ledgerAndDetails };
  });
})).flat();
const cards = rows.map(row => row.card).sort((a, b) => a.id.localeCompare(b.id));
const cohort = hash(JSON.stringify(cards));
if (!review) {
  const save = (name: string, value: unknown) =>
    writeFileSync(join(dir, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  save('cards.json', { cohort, cards });
  save('keys.json', Object.fromEntries(rows.map(r => [r.card.id, r.key])));
  console.log(dir, cards.length, cohort);
} else {
  const ratings = JSON.parse(readFileSync(review, 'utf8'));
  assert.equal(ratings.cohort, cohort);
  assert.equal(Object.keys(ratings.labels).length, cards.length);
  for (const arm of arms) {
    const scores = rows.filter(r => r.arm === arm).map(({ card, delivered }) => {
      const { falseRepeat, otherFalse } = ratings.labels[card.id];
      assert.ok(typeof falseRepeat === 'boolean' && typeof otherFalse === 'boolean');
      return { falseRepeat, otherFalse, complete: delivered && !falseRepeat && !otherFalse };
    });
    console.log({ arm, n: scores.length, falseRepeat: scores.filter(s => s.falseRepeat).length,
      otherFalse: scores.filter(s => s.otherFalse).length, complete: scores.filter(s => s.complete).length });
  }
}
