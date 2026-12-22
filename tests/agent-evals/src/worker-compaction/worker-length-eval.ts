import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { traceSample } from './trace';
import { events, loadCrossing, samples, variation } from './worker-crossing';
import { jobs } from './worker-length';
import { lengthInput } from './worker-middle';
import { gradeLength } from './worker-length-grade';
import { restore } from './worker-view-replay';
import { continueWorker } from './worker-view-run';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, repeats = '1', mode = 'original'] = process.argv;
assert.ok(mode === 'original' || mode === 'middle');
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 4);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
const source = process.env.VIEW_TRACES ?? '.eval-results/worker-continuity-live-b';
const dir = join('.eval-results', 'worker-length-' + tag);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
assert.equal(metadata.model, 'deepseek-v4.1-flash');
const inputs = new Map(samples.map(seed => {
  const cut = loadCrossing(source, seed);
  assert.equal(cut.profile, metadata.fingerprint);
  assert.ok(!cut.views.B.some(m => m.source === 'worker_summary'));
  return [seed, cut];
}));

const queue = jobs(+repeats);
async function run(job: typeof queue[number]) {
  const { key, seed, size, scenario } = job;
  const { task, change, update } = variation(seed, scenario);
  const { input, lines, positions } = lengthInput(job, inputs.get(seed)!, task, mode);
  input.push(...update.map(restore));
  assert.ok(!change?.required.some(id => input.some(m => m.text.includes(id))));
  const start = performance.now();
  // Normal Worker tool loop, no budget handoff, summarizer or truncation.
  const { result, trace } = await traceSample(dir, key, () => continueWorker(input, task, model));
  const ms = Math.round(performance.now() - start);
  assert.ok(trace);
  const log = events(dir, trace);
  const starts = log.filter(r => r.event === 'model.start');
  const ends = log.filter(r => r.event === 'model.end');
  assert.ok(starts.length && starts.every(r => r.role === 'worker'
    && input.every((m, i) => r.messages?.[i]?.content === m.content)));
  assert.ok(ends.length && ends.every(r => r.usage?.inputTokens && r.usage.totalTokens));
  const first = ends[0].usage!.inputTokens;
  const tokens = ends.reduce((sum, r) => sum + r.usage!.totalTokens!, 0);
  const prompt = ends.reduce((sum, r) => sum + r.usage!.inputTokens!, 0);
  const grade = gradeLength(task, change, result.finalText);
  const row = { ...job, trace, model: metadata.model, profile: metadata.fingerprint, lines, mode, positions,
    ms, calls: ends.length, first, prompt, tokens, interrupted: result.interrupted, ...grade };
  writeFileSync(join(dir, key + '.json'), JSON.stringify(row), { mode: 0o600, flag: 'wx' });
  console.log(key, first, grade.passed, grade.extra, ends.length, tokens, ms);
  if (Math.abs(first / (size * 1000) - 1) > 0.01 || result.interrupted) process.exitCode = 1;
}

mkdirSync(dir, { mode: 0o700 });
console.log(metadata.model, dir, queue.length);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const job = queue.shift()!;
    try {
      await run(job);
    } catch (error) {
      console.error(job.key, error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    }
  }
}));
