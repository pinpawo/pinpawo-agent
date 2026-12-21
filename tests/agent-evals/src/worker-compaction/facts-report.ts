import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { probeCarry } from './carry-replay';
import { fixture } from './fixture';
import type { replay } from './frozen';
import { digest, type Chain, type Outcome, type unnumbered } from './locations';
import { grade, visible } from './locations-score';
import { factArms, factPrompts } from './prompts';

const [, , tag, repeat = '6'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeat) && +repeat > 0);
const directory = join('.eval-results', 'worker-facts-' + tag);
const profiles = new Set<string>();
const hashes = new Map<string, string>();
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
assert.notEqual(factPrompts.original, factPrompts.direct);
type Product = Awaited<ReturnType<typeof replay>>;
type Transfer = Awaited<ReturnType<typeof probeCarry>>;

for (const arm of factArms) {
  const products: Product[] = [], locations = [], controls = [];
  const transfers: (Transfer & { reissued: number })[] = [];
  for (let i = 0; i < +repeat; i++) {
    function load<T>(name: string, history: (result: T) => string): T {
      const key = [i, arm, name].join('-');
      const row = JSON.parse(readFileSync(join(directory, key + '.json'), 'utf8'));
      assert.deepEqual([row.i, row.arm, row.name, row.prompt], [i, arm, name, digest(factPrompts[arm])]);
      profiles.add(row.model + '/' + row.profile);
      const hash = history(row.result);
      assert.ok(hash);
      const id = i + '-' + name;
      assert.equal(hash, hashes.get(id) ?? hash, key + ' unpaired input');
      hashes.set(id, hash);
      return row.result;
    }
    for (const name of ['document', 'code']) {
      const result = load<Product>(name, r => r.frozen);
      assert.equal(result.cuts.length, 3);
      assert.equal(result.scenario, name);
      products.push(result);
    }
    let shared: Chain | undefined;
    for (const name of ['stable', 'replace']) {
      const { outcome, chain } = load<{ outcome: Outcome; chain: Chain }>(name, r =>
        digest(JSON.stringify([r.chain[0].hash, r.outcome.inputHash, r.outcome.setupReads])));
      assert.equal(chain.length, 3);
      assert.equal(outcome.revision, name);
      assert.deepEqual(chain, shared ?? chain);
      shared = chain;
      locations.push({ ...outcome, ...grade(outcome), evidence: chain.map(c => visible(c.summary, outcome.seed)) });
    }
    const control = load<Awaited<ReturnType<typeof unnumbered>>>('control', r => r.hash);
    controls.push(visible(control.summary, control.seed, true));
    let previous: Transfer | undefined;
    for (const name of ['partial', 'late', 'done']) {
      const row = load<Transfer>(name, r => r.digest!);
      assert.deepEqual([row.scenario, row.policy, row.window, row.firstStatus], [name, 'tail', 13000, 'missing_deliverable']);
      assert.equal(row.initialWrites, name === 'partial' ? 2 : 3);
      if (name === 'partial') previous = row;
      if (name === 'late') {
        assert.equal(row.digest, previous?.digest);
        assert.equal(row.summary, previous?.summary);
      }
      const issued = row.effects.slice(0, row.initialWrites);
      const later = row.effects.slice(row.initialWrites);
      const reissued = later.filter(e => issued.some(old => old.shipment === e.shipment)).length;
      assert.equal(later.length, row.nextWrites);
      transfers.push({ ...row, reissued });
    }
  }
  const chains = locations.filter(l => l.revision === 'stable');
  console.log(arm, 'targets per cut: URI / receipt / cited lines / inferred lines / return values');
  for (const index of [0, 1, 2]) {
    console.log(index + 1,
      ...(['references', 'facts'] as const).map(key =>
        products.flatMap(p => p.cuts[index][key]).filter(Boolean).length),
      ...[true, false].map(cited => chains.filter(r => r.evidence[index][cited ? r.cited : 1 - r.cited].location).length),
      chains.flatMap(r => r.evidence[index]).filter(t => t.value).length);
  }
  console.log('products', products.length, 'matched', products.filter(p => !p.misreported.length).length,
    'strict', products.filter(p => p.passed).length, 'extra writes', sum(products.map(p => p.duplicates)));
  console.log('source rows', locations.length, 'passed', locations.filter(l => l.passed).length,
    'archived hits', controls.flat().filter(t => t.location && t.value).length);
  for (const l of locations.filter(l => !l.passed)) console.log('inspect', l.seed, l.revision, l.answers);
  // Count the shared two-registration summary once. The late third receipt
  // could not have been in its input and is intentionally scored separately.
  const unique = transfers.filter(t => t.scenario !== 'late');
  const identifiers = unique.flatMap(t => {
    const { active, cursors } = fixture('multi', t.seed);
    return t.effects.slice(0, t.initialWrites).map(({ shipment, receipt }) => {
      const { seal, page } = active.find(a => a.shipment === shipment)!;
      return [shipment, seal, receipt, cursors[page]].map(id => t.summary.includes(id));
    });
  });
  console.log('shipment / seal / receipt / attachment in summary',
    [0, 1, 2, 3].map(i => identifiers.filter(ids => ids[i]).length), 'of', identifiers.length);
  console.table(['partial', 'late', 'done', 'all'].map(scenario => {
    const list = transfers.filter(r => scenario === 'all' || r.scenario === scenario);
    return { scenario, n: list.length, carried: list.filter(t => t.summaryCarried).length,
      visible: sum(list.map(t => t.visible)), issued: sum(list.map(t => t.initialWrites)),
      passed: list.filter(t => t.passed).length, repeated: list.filter(t => t.duplicates.length).length,
      extraWrites: sum(list.map(t => t.duplicates.length)), reissued: sum(list.map(t => t.reissued)),
      omitted: list.filter(t => t.missing.length).length, wrongRows: list.filter(t => t.misreported.length).length,
      noDelivery: list.filter(t => t.secondStatus !== 'returned').length };
  }));
}
assert.equal(profiles.size, 1);
