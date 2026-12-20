import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { digest, experiments, prepare, type Summary } from './history';
import { trial, variants } from './trial';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [series] = process.argv.slice(2);
assert.match(series ?? '', /^[a-z0-9_-]+$/i);
const dir = resolve('.eval-results', 'lifecycle-' + series);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const concurrency = Number(process.env.GOAL_CONCURRENCY ?? 6);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const { fingerprint } = metadata;
const jobs: (() => Promise<void>)[] = [];
let offset = 0;
for (const { scenario, spec, schedule, repeat, arms, batch, id } of experiments()) {
  const key = digest([fingerprint, spec, schedule, repeat]);
  let summaries: Summary[] = [];
  if (schedule !== 'full') {
    const path = resolve(dir, 'summary-' + batch + '.json');
    if (!existsSync(path)) {
      console.error('Missing summary', batch);
      process.exitCode = 1;
      continue;
    }
    const cached = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(key, cached.key);
    summaries = cached.summaries;
  }
  const { messages } = await prepare(spec, schedule, summaries);
  const rows = variants(spec, messages, arms);
  // Rotate launch order; no arm gets a different task, summary or briefing.
  rows.push(...rows.splice(0, offset++ % rows.length));
  for (const variant of rows) {
    const path = resolve(dir, 'job-' + id + '-' + variant.arms[0] + '.json');
    const header = { scenario, schedule, repeat, arms: variant.arms, key,
      summaryHash: digest(summaries), model: metadata.model, fingerprint };
    if (existsSync(path)) {
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(saved.key, key);
      assert.equal(saved.summaryHash, header.summaryHash);
      assert.deepEqual(saved.arms, variant.arms);
      continue;
    }
    jobs.push(async () => {
      try {
        const row = await trial(spec, variant.messages, model);
        writeFileSync(path, JSON.stringify({ ...header, ...row }), { flag: 'wx', mode: 0o600 });
        console.log(id, header.arms.join('/'), row.status, row.files.length, row.views[0].tokens);
      } catch (error) {
        console.error(id, header.arms, error instanceof Error ? error.name : 'Unknown error');
        process.exitCode = 1;
      }
    });
  }
}
console.log({ series, model: metadata.model, jobs: jobs.length });
await Promise.all(Array.from({ length: concurrency }, async () => {
  for (let job; (job = jobs.shift());) await job();
}));
