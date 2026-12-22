import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { fixture } from './fixture';
import { traceSample } from './trace';
import { arms, events, loadCrossing, measure, samples, variation, type Scenario } from './worker-crossing';
import { restore } from './worker-view-replay';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, repeats = '10'] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
const source = process.env.VIEW_TRACES ?? '.eval-results/worker-continuity-live-b';
const dir = join('.eval-results', 'worker-crossing-' + tag);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
// Only the schemas are used. Never enter a tool loop or execute a proposed write.
const toolkit = fixture('multi', samples[0]);
const bound = model.bindTools!(toolkit.tools, { tool_choice: undefined });
const inputs = samples.map(seed => {
  const cut = loadCrossing(source, seed);
  assert.equal(cut.profile, metadata.fingerprint);
  assert.equal(cut.model, metadata.model);
  return { seed, cut };
});

const schedule: Scenario[] = ['unchanged', 'correction', 'unchanged', 'gap'];
const jobs = Array.from({ length: +repeats }, (_, round) =>
  schedule.flatMap((scenario, slot) => inputs.flatMap(({ seed, cut }, index) => {
    const i = scenario === 'unchanged' ? round * 2 + slot / 2 : round;
    const { task, change, update } = variation(seed, scenario);
    return arms.map((_, j) => {
      const arm = arms[(round + slot + index + j) % arms.length];
      const expected = [...cut.views[arm], ...update];
      assert.ok(!change?.required.some(id => expected.some(m => m.content.includes(id))));
      return { arm, seed, scenario, i, expected, change, cursors: task.cursors, prefixPages: cut.prefixPages };
    });
  }))).flat();

async function run(job: typeof jobs[number]) {
  const { arm, seed, scenario, i, expected, change, cursors, prefixPages } = job;
  const key = [i, seed, scenario, arm].join('-');
  const { trace, result } = await traceSample(dir, key, async () => {
    const answer = await bound.invoke(expected.map(restore), { signal: AbortSignal.timeout(120_000) });
    return measure(answer, cursors, prefixPages, change);
  });
  assert.ok(trace);
  const rows = events(dir, trace);
  const starts = rows.filter(e => e.event === 'model.start');
  const ends = rows.filter(e => e.event === 'model.end');
  assert.ok(starts.length === 1 && ends.length === 1 && starts[0].id === ends[0].id);
  assert.ok(isDeepStrictEqual(starts[0].messages, expected), 'Worker input drifted');
  assert.ok(!rows.some(e => e.event.startsWith('tool.')));
  const record = { arm, seed, scenario, i, model: metadata.model, profile: metadata.fingerprint,
    trace, usage: ends[0].usage, result };
  writeFileSync(join(dir, key + '.json'), JSON.stringify(record), { mode: 0o600, flag: 'wx' });
  console.log(key, result.decision, result.reads, result.writes);
}

mkdirSync(dir, { mode: 0o700 });
console.log(metadata.model, dir, jobs.length);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (jobs.length) {
    const job = jobs.shift()!;
    try {
      await run(job);
    } catch (error) {
      console.error(job.i, job.seed, job.scenario, job.arm, error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    }
  }
}));
assert.deepEqual(toolkit.score('').effects, []);
assert.deepEqual(toolkit.score('').visits, []);
