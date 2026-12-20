import assert from 'node:assert/strict';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { gradeDocument } from '../compaction/grading';
import { parallel, store } from '../compaction/matrix';
import { matrix, variants, evidence } from './matrix';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const cache = store(process.argv[2]);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'judge' });
const jobs: (() => Promise<void>)[] = [];
const ready = process.argv.includes('--ready');
for (const row of matrix()) {
  const name = 'chain-' + row.id;
  if (ready && !cache.has(name)) continue;
  for (const { id } of variants(row, cache.read(name))) {
    if (ready && !cache.has('worker-' + id)) continue;
    const { result } = cache.read('worker-' + id);
    const { source, input } = evidence(row, result.files);
    const path = 'grade-' + id;
    if (cache.has(path)) {
      const saved = cache.read(path);
      assert.equal(saved.input, input);
      assert.equal(saved.fingerprint, metadata.fingerprint);
      continue;
    }
    jobs.push(async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          const grade = await gradeDocument(model, row, result.files, source);
          cache.write(path, { input, fingerprint: metadata.fingerprint, grade });
          return;
        } catch (error) {
          if (attempt === 3) throw error;
        }
      }
    });
  }
}
console.log({ model: metadata.model, judgments: jobs.length });
await parallel(jobs);
