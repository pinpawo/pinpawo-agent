import assert from 'node:assert/strict';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { digest } from '../lifecycle/history';
import { documentEvidence, gradeDocument, gradeSummary, rubric, type Manuscript } from './grading';
import { manuscripts, matrix, parallel, store, type Chain } from './matrix';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const cache = store(process.argv[2]);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'judge' });
const { fingerprint } = metadata;
const jobs: (() => Promise<void>)[] = [];

function enqueue(id: string, payload: unknown, score: () => Promise<unknown>) {
  const name = 'grade-' + id;
  const input = digest(payload);
  if (cache.has(name)) {
    const saved = cache.read(name);
    assert.equal(saved.input, input);
    assert.equal(saved.fingerprint, fingerprint);
    return;
  }
  jobs.push(async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        const grade = await score();
        cache.write(name, { input, fingerprint, grade });
        return;
      } catch (error) {
        if (attempt === 3) {
          console.error(id);
          throw error;
        }
      }
    }
  });
}

for (const row of matrix()) {
  const chain: Chain = cache.read('chain-' + row.id);
  for (const { summary, at } of chain.summaries) {
    const checks = rubric(row, at);
    enqueue(row.id + '-' + at, [checks, summary], () => gradeSummary(model, checks, summary));
  }
  for (const job of manuscripts(row, chain)) {
    const worker = 'worker-' + job.id;
    const { result }: { result: Manuscript } = cache.read(worker);
    const { id, input, source } = documentEvidence(job, result.files);
    enqueue(id, input, () => gradeDocument(model, job, result.files, source));
  }
}
console.log({ model: metadata.model, judgments: jobs.length });
await parallel(jobs);
