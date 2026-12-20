import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { mainConversationMessages } from '../../../../../packages/pet-agent/src/agent/messages';
import { Script, call } from '../../queue-root-fixture';
import { scenarios } from '../lifecycle/cases';
import { digest, goalMessages, prepare, schedules } from '../lifecycle/history';
import { trial } from '../lifecycle/trial';
import { arms, manuscripts, matrix } from './matrix';
import { criteria } from './criteria';
import { prompts, Summarizer } from './prompts';

test('the prompt comparison changes only the system message given the same previous summary', async () => {
  const spec = scenarios.manualReturn;
  const messagesByArm = await Promise.all(arms.map(async arm => {
    const script = new Script([1, 2, 3, 4].map(i => new AIMessage('shared-' + i)));
    const model = new Summarizer(prompts[arm], script);
    const { messages, summaries } = await prepare(spec, 'return', model);
    assert.deepEqual(summaries.map(s => s.at), [30, 60, 90, 120]);
    assert.equal(goalMessages(messages).length, 94);
    assert.equal(mainConversationMessages(messages).length, 11);
    for (const [i, input] of script.inputs.entries()) {
      assert.ok(SystemMessage.isInstance(input[0]));
      assert.equal(input.length, 2);
      assert.equal(model.requests[i].human, digest(input[1].text));
      if (arm === 'A') assert.equal(digest(input.map(m => m.text)), summaries[i].inputHash);
      const end = summaries[i].at - 5;
      assert.ok(input[1].text.includes(spec.history[end - 1][0]));
      assert.ok(!input[1].text.includes(spec.history[end][0]));
    }
    return model.requests;
  }));
  for (let i = 0; i < 4; i++) {
    assert.equal(new Set(messagesByArm.map(requests => requests[i].system)).size, 3);
    assert.equal(new Set(messagesByArm.map(requests => requests[i].human)).size, 1);
  }
});

test('file variants expose just one historical reference and let the Worker read the draft', async () => {
  for (const row of matrix()) {
    const { scenario, spec, file, repeat, arm, schedule } = row;
    for (const at of schedules[schedule]) assert.ok(criteria(scenario, at));
    if (!file || repeat !== 1 || arm !== 'A') continue;
    const original = scenarios[scenario].history;
    assert.deepEqual(spec.history.map(t => t.slice(0, 2)), original.map(t => t.slice(0, 2)));
    const changed = spec.history.filter((t, i) => t[2] !== original[i][2]);
    assert.equal(changed.length, 1);
    assert.ok(changed[0][2].includes(file.filename));
    assert.ok(!changed[0][2].includes(file.body));
    const responses = schedules[schedule].map(() => new AIMessage(file.filename));
    const { messages } = await prepare(spec, schedule, new Script(responses));
    const document = { filename: 'result.md', body: 'saved' };
    const worker = new Script([call('read_document', { filename: file.filename }),
      call('save_document', document), new AIMessage(document.filename)]);
    const result = await trial(spec, messages, worker, file);
    assert.deepEqual(result.reads, [file.filename]);
    assert.deepEqual(result.files, [document]);
    const data = worker.inputs[1].find(ToolMessage.isInstance);
    assert.equal(JSON.parse(data!.text).body, file.body);
  }
});

test('the two date probes share the same tail, task and file, with no dates in their Worker input', async () => {
  const row = [...matrix()].find(r => r.file && r.scenario === 'withdrawReturn')!;
  const responses = schedules[row.schedule].map(() => new AIMessage(row.file!.filename));
  const { summaries } = await prepare(row.spec, row.schedule, new Script(responses));
  const probes = manuscripts(row, { summaries, requests: [] }).filter(j => j.id.endsWith('-dates'));
  assert.equal(probes.length, 2);
  assert.deepEqual(probes[0].spec, probes[1].spec);
  assert.deepEqual(probes[0].file, probes[1].file);
  const hashes = new Set<string>();
  for (const job of probes) {
    const { messages } = await prepare(job.spec, row.schedule, job.summaries);
    const worker = new Script([call('save_document', { filename: 'out.md', body: 'sample' }), new AIMessage('out.md')]);
    const result = await trial(job.spec, messages, worker, job.file);
    hashes.add(result.views[0].withoutSummaryHash);
    const text = worker.inputs[0].map(m => m.text).join('\n');
    assert.equal(text.includes(job.file!.filename), !job.id.includes('-masked'));
    for (const date of ['2026 年 4 月 11 日', '2026 年 4 月 25 日']) {
      assert.ok(job.file!.body.includes(date));
      assert.ok(!text.includes(date));
    }
  }
  assert.equal(hashes.size, 1);
});
