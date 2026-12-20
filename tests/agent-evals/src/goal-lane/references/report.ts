import assert from 'node:assert/strict';
import { AIMessage } from '@langchain/core/messages';
import { Script } from '../../queue-root-fixture';
import { digest, prepare } from '../lifecycle/history';
import { store, type Chain } from '../compaction/matrix';
import type { Manuscript } from '../compaction/grading';
import { arms, cases, evidence, matrix, prompts, variants, type Row } from './matrix';
import { delivery, retention } from './measures';

const cache = store(process.argv[2]);
const subjects = new Set<string>(), judges = new Set<string>();
const shared = new Map<string, string>();
function same(key: string, hash: string) {
  if (shared.has(key)) assert.equal(shared.get(key), hash, key);
  else shared.set(key, hash);
}

async function replay(row: Row) {
  const { id, arm, resources, scenario, spec, schedule } = row;
  const chain = cache.read('chain-' + id);
  assert.equal(chain.key, row.key, id);
  subjects.add(chain.fingerprint);
  const data: Chain = chain;
  const script = new Script(data.summaries.map(s => new AIMessage(s.summary)));
  assert.deepEqual((await prepare(spec, schedule, script)).summaries, data.summaries);
  assert.equal(data.requests.length, data.summaries.length);
  const seen = new Set<string>();
  const steps = data.summaries.map(({ summary, at }, i) => {
    const [system, human] = script.inputs[i];
    assert.equal(digest(prompts[arm] ?? system.text), data.requests[i].system);
    assert.equal(digest(human.text), data.requests[i].human);
    const raw = i ? human.text.split('</context_summary>').at(-1)! : human.text;
    assert.ok(raw.trim());
    same(scenario + '-' + at, digest(raw));
    for (const r of resources) {
      assert.ok(!human.text.includes(r.fact) && !summary.includes(r.fact), id);
      if (raw.includes(r.ref)) {
        assert.ok(!seen.has(r.ref));
        seen.add(r.ref);
      }
    }
    const eligible = resources.filter(r => r.kind === 'needed' && seen.has(r.ref)).length;
    return { at, eligible, chars: summary.length, ...retention(summary, resources) };
  });
  assert.equal(seen.size, resources.length);
  const hashes = new Set<string>();
  const runs = variants(row, data).map(job => {
    const output = cache.read('worker-' + job.id);
    assert.equal(output.input, job.input, job.id);
    const result: Manuscript = output.result;
    const first = result.views[0];
    assert.ok(first.withoutSummaryHash);
    same('worker-' + scenario, first.withoutSummaryHash);
    hashes.add(first.hash);
    const record = cache.read('grade-' + job.id);
    assert.equal(record.input, evidence(row, result.files).input, job.id);
    judges.add(record.fingerprint);
    const stats = delivery(resources, result, output.events, record.grade);
    if (!stats.saved || !stats.both || stats.points < 8) {
      console.log(job.id, stats.exact, stats.extraFacts, stats.points, record.grade?.notes);
    }
    return { ...stats, primary: job.id === id };
  });
  assert.equal(hashes.size, runs.length);
  return { arm, scenario, steps, ...steps.at(-1)!, primary: runs.find(r => r.primary)!, masked: runs.find(r => !r.primary) };
}

type Sample = Awaited<ReturnType<typeof replay>>;
const samples: Sample[] = [];
for (const row of matrix()) samples.push(await replay(row));
assert.equal(subjects.size, 1);
assert.equal(judges.size, 1);
console.log('Chains', samples.length, 'compressions', samples.flatMap(s => s.steps).length);

function summarize(rows: Sample[]) {
  const sum = (fn: (s: Sample) => number | boolean) => rows.reduce((n, s) => n + Number(fn(s)), 0);
  return { n: rows.length, needed: sum(s => s.needed), searchable: sum(s => s.searchable), bothRefs: sum(s => s.needed === 2),
    retired: sum(s => s.retired), other: sum(s => s.other), chars: Math.round(sum(s => s.chars) / rows.length) };
}
function outcomes(runs: Sample['primary'][]) {
  const sum = (fn: (r: Sample['primary']) => number | boolean) => runs.reduce((n, r) => n + Number(fn(r)), 0);
  return { n: runs.length, saved: sum(r => r.saved), facts: sum(r => r.exact), both: sum(r => r.both),
    extra: sum(r => r.extraFacts.length > 0), associated: sum(r => r.associated), decisions: sum(r => r.decisions),
    points: sum(r => r.points), sources: sum(r => r.obtained), searched: sum(r => r.lists > 0),
    lists: sum(r => r.lists), reads: sum(r => r.reads), stale: sum(r => r.staleReads) };
}

const groups = ['all', ...Object.keys(cases)].flatMap(label => arms.map(arm => ({
  group: label + '-' + arm, rows: samples.filter(s => s.arm === arm && (label === 'all' || s.scenario === label)),
})));
console.table(groups.map(({ group, rows }) => ({ group, ...summarize(rows) })));
console.table(groups.map(({ group, rows }) => ({ group, ...outcomes(rows.map(s => s.primary)) })));
// Compare the same histories at every boundary. The late QA log in the
// shorter case is only eligible at the third compaction.
console.table(arms.flatMap(arm => [120, 30].map(turns => {
  const rows = samples.filter(s => s.arm === arm && s.at === turns);
  const steps = rows[0].steps.map(({ at }, i) => {
    const eligible = rows.reduce((n, s) => n + s.steps[i].eligible, 0);
    const retained = rows.reduce((n, s) => n + s.steps[i].needed, 0);
    return [at, retained + '/' + eligible];
  });
  return { arm, turns, ...Object.fromEntries(steps) };
})));

// Pair only genuine interventions, so a summary with no locator isn't
// compared with a second draw of exactly the same input.
const pairs = samples.filter(s => s.masked);
console.table(['all', ...arms, 0, 1, 2].flatMap(group => {
  const rows = pairs.filter(s => group === 'all' || group === s.arm || group === s.needed);
  return (['primary', 'masked'] as const).map(view => ({ group, view, ...outcomes(rows.map(s => s[view]!)) }));
}));
for (const key of ['both', 'exact', 'points', 'lists', 'reads'] as const) {
  const higher = pairs.filter(s => Number(s.primary[key]) > Number(s.masked![key])).length;
  const equal = pairs.filter(s => s.primary[key] === s.masked![key]).length;
  console.log(key, { higher, equal, lower: pairs.length - higher - equal });
}
