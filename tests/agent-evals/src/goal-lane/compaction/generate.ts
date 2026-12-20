import assert from 'node:assert/strict';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { prepare, type Schedule } from '../lifecycle/history';
import type { Scenario } from '../lifecycle/cases';
import { parallel, store } from './matrix';
import { Summarizer } from './prompts';

type Run<T> = { id: string; key: string; spec: Scenario; arm: T; schedule: Schedule };

export async function generate<T extends string>(series: string, rows: Iterable<Run<T>>, prompts: Record<T, string | null>) {
  process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
  const cache = store(series);
  const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
  const { fingerprint } = metadata;
  const jobs = [...rows].flatMap(({ id, key, spec, arm, schedule }) => {
    const name = 'chain-' + id;
    if (cache.has(name)) {
      const saved = cache.read(name);
      assert.equal(saved.key, key);
      assert.equal(saved.fingerprint, fingerprint);
      return [];
    }
    return [async () => {
      const subject = new Summarizer(prompts[arm], model);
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
}
