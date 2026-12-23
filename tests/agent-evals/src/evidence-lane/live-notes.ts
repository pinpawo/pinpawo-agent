// One process per adapter. Only setup uses fixed model replies. All measured
// choices, including further delegations, go to the official model endpoint.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { petHostContext } from '../worker-compaction/pet-host';
import { traceSample } from '../worker-compaction/trace';
import { profileId, subject } from '../worker-progress/subject';
import { cross, pairedTasks, tasks, variants } from './cross-notes';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, repeats = '2', mode = 'main'] = process.argv;
const arm = process.env.NOTE_LANE;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 1);
assert.ok(arm && /^[ABCD]$/.test(arm) && process.execArgv.some(a => a.endsWith('/evidence-lane/install.ts')));
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isSafeInteger(+repeats) && +repeats > 0 && Number.isSafeInteger(parallel) && parallel > 0);
assert.equal(profileId, 'deepseek-v4-flash');
const { model, metadata, output } = subject();
const context = await petHostContext();
const hash = createHash('sha256').update(JSON.stringify(context));
for (const file of ['live-notes', 'cross-notes', 'install', 'notes', 'publication', '../worker-progress/subject']) {
  hash.update(readFileSync(new URL('./' + file + '.ts', import.meta.url)));
}
const inputs = hash.digest('hex');
const dir = join('.eval-results', 'notes-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
assert.ok(mode === 'main' || (mode === 'paired' && arm === 'C'));
const queue = Array.from({ length: +repeats }, (_, i) =>
  (mode === 'paired' ? pairedTasks : tasks).flatMap(task => [false, true].flatMap(compressed =>
    (mode === 'paired' ? variants : [undefined]).map(variant => ({ task, i, compressed, variant }))))).flat();
console.log(metadata.model, arm, queue.length, output);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const job = queue.shift()!;
    const key: string = [job.task, job.i, job.compressed ? 'compact' : 'raw', job.variant ?? arm].join('-');
    const spec: Record<string, unknown> = { key, task: job.task, compressed: job.compressed, i: job.i,
      ...(job.variant && { variant: job.variant }), arm, inputs, profile: metadata.fingerprint, model: metadata.model, output };
    const file = join(dir, key + '.json');
    try {
      if (!existsSync(file)) {
        const { result, trace } = await traceSample(dir, key, () => cross(job, model, context));
        assert.ok(trace);
        writeFileSync(file, JSON.stringify({ spec, trace, result }), { flag: 'wx', mode: 0o600 });
      }
      const row = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual(row.spec, spec);
      console.log(key, row.result.elapsed, row.result.delegations);
    } catch (error) {
      console.error(key, error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    }
  }
}));
