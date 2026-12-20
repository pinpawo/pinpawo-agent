import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { Script } from '../../queue-root-fixture';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { digest, prepare, type Summary } from '../lifecycle/history';
import { gradeSummary, rubric } from './grading';
import { matrix, parallel, store } from './matrix';
import { prompts, Summarizer } from './prompts';

// Replay the two historical failure inputs without letting the new prompt
// change their first summary. Generate a fresh baseline for both as well.
process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const cache = store(process.argv[2]);
const previous = process.argv[3];
assert.match(previous ?? '', /^[a-z0-9_-]+$/i);
const profileId = 'deepseek-v4-flash-wasu';
const subject = createDecisionEvalModel({ profileId, role: 'subject' });
const judge = createDecisionEvalModel({ profileId, role: 'judge' });
const jobs: (() => Promise<void>)[] = [];
for (const row of matrix()) {
  if (row.group !== 'long' || row.scenario !== 'manualReturn') continue;
  const { scenario, spec, schedule, repeat, arm } = row;
  const path = resolve('.eval-results', 'lifecycle-' + previous, 'summary-' + [scenario, schedule, repeat].join('-') + '.json');
  const source: { key: string; summaries: Summary[] } = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(source.key, digest([subject.metadata.fingerprint, spec, schedule, repeat]));
  const replay = new Script(source.summaries.map(s => new AIMessage(s.summary)));
  const { summaries } = await prepare(spec, schedule, replay);
  assert.deepEqual(summaries, source.summaries);
  const input = replay.inputs[1];
  const checks = rubric(row, 60);
  const key = digest([source.key, summaries[1].inputHash, prompts[arm], checks, judge.metadata.fingerprint]);
  for (const draw of [1, 2]) {
    const name = ['frozen', repeat, arm, draw].join('-');
    if (cache.has(name)) {
      assert.equal(cache.read(name).key, key);
      continue;
    }
    jobs.push(async () => {
      const model = new Summarizer(prompts[arm], subject.model);
      const summary = (await model.invoke(input)).text;
      assert.ok(summary.trim());
      const request = model.requests[0];
      assert.equal(request.human, digest(input[1].text));
      const grade = await gradeSummary(judge.model, checks, summary);
      cache.write(name, { key, originalHash: summaries[1].inputHash, request, summary, grade });
      console.log(name, grade.knowledge, grade.decisions, grade.state);
    });
  }
}
await parallel(jobs);
