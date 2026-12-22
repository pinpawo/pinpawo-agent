// node --import tsx/esm src/worker-compaction/supervisor-boundary-eval.ts <tag> [repeats] [main|unfinished] [boundary|role]
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { arms, digest, runBoundary } from './supervisor-boundary';
import { controls, cut, seeds, unfinished, type Scenario } from './supervisor-cut';
import { traceSample } from './trace';
import { events } from './worker-crossing';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, repeats = '2', suite = 'main', mode = 'boundary'] = process.argv;
assert.ok(mode === 'boundary' || mode === 'role');
const study = mode;
assert.ok(suite === 'main' || suite === 'unfinished');
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 12);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
assert.equal(metadata.model, 'deepseek-v4.1-flash');
const dir = join('.eval-results', 'supervisor-boundary-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const cases = suite === 'unfinished' ? unfinished.map(seed => ({ seed, scenario: 'unfinished' as const })) : seeds.flatMap(seed => {
  const scenarios: Scenario[] = ['complete'];
  if (controls.includes(seed)) scenarios.push('omitted', 'conflict', 'correction');
  return scenarios.map(scenario => ({ seed, scenario }));
});
// Rotate the four arms within each block. Resume only jobs without a completed record.
const jobs = Array.from({ length: +repeats }, (_, i) => cases.flatMap((_, j) => {
  const { seed, scenario } = cases[(j + i * 7) % cases.length];
  return arms.map((_, k) => {
    const arm = arms[(k + i + j) % arms.length];
    return { seed, scenario, arm, i, key: [i, scenario, seed, arm].join('-') };
  });
})).flat().filter(job => {
  const path = join(dir, job.key + '.json');
  if (!existsSync(path)) return true;
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).study ?? 'boundary', study, 'Use a separate tag for each study');
  return false;
});

async function run(job: typeof jobs[number]) {
  const { seed, scenario, arm, key } = job;
  const sample = await cut(seed, scenario, process.env.SUPERVISOR_TRACES);
  const start = Date.now();
  const { result, trace } = await traceSample(dir, key, () => runBoundary(sample, arm, model, model, study));
  assert.ok(trace);
  const log = events(dir, trace);
  const first = log.find(e => e.role === 'root');
  assert.ok(first?.messages);
  assert.equal(digest(first.messages), result.first);
  const stats = { ms: Date.now() - start, tokens: log.reduce((n, e) => n + (e.usage?.totalTokens ?? 0), 0),
    supervisor: log.filter(e => e.role === 'root').length, worker: log.filter(e => e.role === 'worker').length };
  writeFileSync(join(dir, key + '.json'), JSON.stringify({ ...job, study, seq: sample.seq, trace, stats, result,
    model: metadata.model, profile: metadata.fingerprint }), { flag: 'wx', mode: 0o600 });
  console.log(key, result.passed, result.delegations, result.reads, result.targetRead, stats.ms);
}
console.log(metadata.model, dir, jobs.length);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (jobs.length) {
    const job = jobs.shift()!;
    try {
      await run(job);
    } catch (error) {
      console.error(job.key, error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    }
  }
}));
