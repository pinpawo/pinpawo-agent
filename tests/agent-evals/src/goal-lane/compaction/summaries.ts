import assert from 'node:assert/strict';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { prepare } from '../lifecycle/history';
import { matrix, parallel, store } from './matrix';
import { Summarizer } from './prompts';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const cache = store(process.argv[2]);
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const { fingerprint } = metadata;
const jobs = [...matrix()].flatMap(({ id, key, spec, arm, schedule }) => {
  const name = 'chain-' + id;
  if (cache.has(name)) {
    const saved = cache.read(name);
    assert.equal(saved.key, key);
    assert.equal(saved.fingerprint, fingerprint);
    return [];
  }
  return [async () => {
    const subject = new Summarizer(arm, model);
    try {
      const { summaries } = await prepare(spec, schedule, subject);
      assert.equal(summaries.length, subject.requests.length);
      cache.write(name, { key, model: metadata.model, fingerprint, summaries, requests: subject.requests });
      console.log(id, summaries.map(s => s.summary.length));
    } catch (error) {
      console.error(id, 'completed steps', subject.requests.length);
      throw error;
    }
  }];
});
console.log({ model: metadata.model, chains: jobs.length });
await parallel(jobs);
