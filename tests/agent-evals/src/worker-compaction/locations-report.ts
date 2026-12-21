import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, locationPrompts, revisions, type Chain, type Outcome, type Policy } from './locations';
import { source } from './locations-fixture';
import { measure, visible } from './locations-score';

const [, , tag, repeat = '6'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeat) && +repeat > 0);
const directory = join('.eval-results', 'worker-locations-' + tag);
const policies = Object.keys(locationPrompts) as Policy[];
const rows: (Outcome & ReturnType<typeof measure>)[] = [];
const histories = [];
const profiles = new Set<string>();
for (let i = 0; i < +repeat; i++) {
  const firstCut = new Set<string>(), controls = new Set<string>();
  const inputs = new Map<string, string>();
  for (const policy of policies) {
    function read(suffix: string) {
      const file = join(directory, [i, policy, suffix].join('-') + '.json');
      const row = JSON.parse(readFileSync(file, 'utf8'));
      assert.equal(row.policy, policy);
      assert.equal(row.seed, 'locations-' + i);
      assert.equal(row.prompt, digest(locationPrompts[policy]));
      profiles.add(row.model + '/' + row.profile);
      return row;
    }
    const control = read('control');
    controls.add(control.hash);
    const current = source(control.seed, 'replace');
    const baseline = read('stable') as Outcome & { chain: Chain };
    firstCut.add(baseline.chain[0].hash);
    assert.equal(baseline.chain.length, 3);
    const evidence = baseline.chain.map(c => visible(c.summary, baseline.seed));
    histories.push({ policy, evidence, cited: baseline.cited, tokens: measure(baseline).history,
      controlValues: current.targets.every(t => control.summary.includes(t.value)),
      archiveHits: visible(control.summary, control.seed, true).filter(t => t.location && t.value).length,
      controlTokens: control.tokens.totalTokens });
    for (const revision of revisions) {
      const row = read(revision) as Outcome & { chain: Chain };
      assert.equal(row.revision, revision);
      assert.equal(row.version, revision === 'warned' ? 'replace' : revision.replace('brief-', ''));
      assert.deepEqual(row.chain, baseline.chain);
      assert.deepEqual(row.setupReads, baseline.setupReads);
      assert.equal(row.usage.filter(u => u.stage === 'history').length, revision === 'stable' ? 3 : 0);
      const key = revision === 'warned' ? 'warned' : revision.startsWith('brief-') ? 'brief' : 'current';
      assert.equal(row.inputHash, inputs.get(key) ?? row.inputHash);
      inputs.set(key, row.inputHash);
      const result = measure(row);
      if (!result.passed) console.log('review', i, policy, revision, result.answers);
      rows.push({ ...row, ...result });
    }
  }
  assert.equal(firstCut.size, 1);
  assert.equal(controls.size, 1);
}
assert.equal(profiles.size, 1);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
for (const policy of policies) {
  const history = histories.filter(h => h.policy === policy);
  console.log(policy, 'cited/raw per cut', [0, 1, 2].map(c => [true, false].map(cited =>
    sum(history.map(h => +h.evidence[c][cited ? h.cited : 1 - h.cited].location)))),
  'values', sum(history.map(h => h.evidence.flat().filter(t => t.value).length)),
  'history mean', Math.round(sum(history.map(h => h.tokens)) / history.length),
  'archive hits', sum(history.map(h => h.archiveHits)),
  'controls with both values', history.filter(h => h.controlValues).length);
}
console.log('condition arm n pass staleLine staleValue oldHit calls lines repeated unchanged meanTokens medianTokens');
for (const group of [...revisions, 'primary', 'brief', 'all']) for (const policy of policies) {
  const samples = rows.filter(r => r.policy === policy && (group === 'all' || r.revision === group
    || (group === 'primary' && !r.revision.startsWith('brief-')) || (group === 'brief' && r.revision.startsWith('brief-'))));
  const total = (key: 'calls' | 'lines' | 'repeated' | 'unchanged') => sum(samples.map(r => r[key]));
  const tokens = samples.map(r => r.continuation).sort((a, b) => a - b);
  const n = samples.length;
  console.log(group, policy, n, samples.filter(r => r.passed).length,
    samples.filter(r => r.answers.some(a => a.staleLine)).length,
    samples.filter(r => r.answers.some(a => a.staleValue)).length, samples.filter(r => r.oldHit).length,
    total('calls'), total('lines'), total('repeated'), total('unchanged'), Math.round(sum(tokens) / n),
    Math.round((tokens[Math.floor((n - 1) / 2)] + tokens[Math.floor(n / 2)]) / 2));
}
for (const other of ['A', 'B']) for (const key of ['continuation', 'lines', 'calls', 'repeated'] as const) {
  const differences = rows.filter(r => r.policy === 'C').map(r => r[key] - rows.find(x =>
    x.policy === other && r.revision === x.revision && r.seed === x.seed)![key]);
  console.log('C vs', other, key, 'less/equal/more', [-1, 0, 1].map(sign =>
    differences.filter(d => Math.sign(d) === sign).length));
}
for (const stage of ['history', 'worker', 'recap']) {
  const calls = rows.flatMap(r => r.usage).filter(u => u.stage === stage);
  console.log(stage, calls.length, 'calls', sum(calls.map(c => c.input + c.output)), 'tokens');
}
console.log('control tokens', sum(histories.map(h => h.controlTokens)));
