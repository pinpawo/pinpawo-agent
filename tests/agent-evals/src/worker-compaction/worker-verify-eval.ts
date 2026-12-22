import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { traceSample } from './trace';
import { events } from './worker-crossing';
import { grade, jobs, prepare } from './worker-verify';
import { restore } from './worker-view-replay';
import { continueWorker } from './worker-view-run';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, repeats = '4', study] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
const dir = join('.eval-results', 'worker-verify-' + tag);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
assert.equal(metadata.model, 'deepseek-v4.1-flash');
const queue = jobs(+repeats, study);

async function run(job: typeof queue[number]) {
  const { key } = job;
  const { input, task, change, profile, seeded, prefixPages } = await prepare(job);
  assert.equal(profile, metadata.fingerprint);
  const messages = input.map(restore);
  const start = performance.now();
  const { trace, result } = await traceSample(dir, key, () => continueWorker(messages, task, model));
  const ms = Math.round(performance.now() - start);
  assert.ok(trace);
  const log = events(dir, trace);
  const ends = log.filter(e => e.event === 'model.end');
  assert.ok(ends.length && ends.every(e => e.usage?.totalTokens));
  const tokens = ends.reduce((sum, e) => sum + e.usage!.totalTokens, 0);
  const score = grade(task, change, result.finalText, seeded, prefixPages);
  const row = { ...job, trace, profile, model: metadata.model, ms, calls: ends.length, tokens,
    interrupted: result.interrupted, ...score };
  writeFileSync(join(dir, key + '.json'), JSON.stringify(row), { mode: 0o600, flag: 'wx' });
  console.log(key, score.passed, score.extra, score.old, score.newWrites, ends.length, tokens, ms);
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
