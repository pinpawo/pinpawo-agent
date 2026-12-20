import assert from 'node:assert/strict';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { prepare } from '../lifecycle/history';
import { trial } from '../lifecycle/trial';
import { manuscripts, matrix, parallel, store } from './matrix';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const cache = store(process.argv[2]);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const jobs: (() => Promise<void>)[] = [];
for (const row of matrix()) {
  const source = cache.read('chain-' + row.id);
  assert.equal(source.key, row.key);
  assert.equal(source.fingerprint, metadata.fingerprint);
  for (const { id, summaries, input, spec, file } of manuscripts(row, source)) {
    const name = 'worker-' + id;
    if (cache.has(name)) {
      assert.equal(cache.read(name).input, input);
      continue;
    }
    jobs.push(async () => {
      const { messages } = await prepare(spec, row.schedule, summaries);
      const result = await trial(spec, messages, model, file);
      cache.write(name, { input, result });
      console.log(id, result.status, result.files.length, result.reads.length);
    });
  }
}
console.log({ model: metadata.model, jobs: jobs.length });
await parallel(jobs);
