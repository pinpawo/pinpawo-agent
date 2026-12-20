import assert from 'node:assert/strict';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { parallel, store } from '../compaction/matrix';
import { prepare } from '../lifecycle/history';
import { trialWithDrive } from '../lifecycle/trial';
import { referenceDrive } from './drive';
import { matrix, variants } from './matrix';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const cache = store(process.argv[2]);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const jobs: (() => Promise<void>)[] = [];
for (const row of matrix()) {
  const name = 'chain-' + row.id;
  if (!cache.has(name) && process.argv.includes('--ready')) continue;
  const chain = cache.read(name);
  assert.equal(row.key, chain.key);
  assert.equal(chain.fingerprint, metadata.fingerprint);
  for (const { id, summaries, input } of variants(row, chain)) {
    const path = 'worker-' + id;
    if (cache.has(path)) {
      assert.equal(cache.read(path).input, input);
      continue;
    }
    jobs.push(async () => {
      const { messages } = await prepare(row.spec, row.schedule, summaries);
      const drive = referenceDrive(row.resources);
      const result = await trialWithDrive(row.spec, messages, model, drive);
      cache.write(path, { input, result, events: drive.events });
      console.log(id, result.status, result.files.length, drive.lists.length, drive.reads.length);
    });
  }
}
console.log({ model: metadata.model, jobs: jobs.length });
await parallel(jobs);
