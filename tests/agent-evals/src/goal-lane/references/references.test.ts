import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { call, Script } from '../../queue-root-fixture';
import { Summarizer } from '../compaction/prompts';
import { goalMessages, prepare, schedules } from '../lifecycle/history';
import { trialWithDrive } from '../lifecycle/trial';
import { referenceDrive } from './drive';
import { cases, matrix, prompts, variants } from './matrix';
import { delivery, retention } from './measures';

for (const [name, { spec, resources }] of Object.entries(cases)) {
  test(name + ' includes each locator once, with the answers confined to its sources', async () => {
    const schedule = spec.history.length === 30 ? 'repeated' : 'return';
    const script = new Script(schedules[schedule].map((_, i) => new AIMessage('step-' + i)));
    const { messages } = await prepare(spec, schedule, new Summarizer(prompts.D, script));
    const promptsText = script.inputs.flat().map(m => m.text).join('\n');
    const goals = goalMessages(messages).map(m => m.text).join('\n');
    const tail = messages.map(m => m.text).join('\n');
    for (const r of resources) {
      assert.equal(promptsText.split(r.ref).length, 2);
      assert.ok(!promptsText.includes(r.fact));
      assert.ok(!goals.includes(r.ref) && !tail.includes(r.ref));
      assert.ok(!spec.request.includes(r.ref) && !spec.task.includes(r.ref));
    }
  });
}

test('reference ablation changes just the final summary, without altering available tools or answers', async () => {
  const row = [...matrix()][0];
  const sources = row.resources.filter(r => r.kind === 'needed');
  const ref = sources[0].ref;
  const subject = new Summarizer(prompts.D, new Script(schedules[row.schedule].map(() => new AIMessage(ref))));
  const { summaries } = await prepare(row.spec, row.schedule, subject);
  const inputs = variants(row, { summaries, requests: subject.requests });
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs[0].summaries.slice(0, -1), inputs[1].summaries.slice(0, -1));
  const hashes = new Set<string>();
  for (const input of inputs) {
    const masked = input.id.endsWith('-masked');
    const { messages } = await prepare(row.spec, row.schedule, input.summaries);
    const drive = referenceDrive(row.resources);
    const document = { filename: 'final.md', body: sources.map(r => r.fact).join(' ') };
    const script = new Script([
      ...(masked ? [call('list_resources', {})] : []),
      ...sources.map(r => call('read_resource', { ref: r.ref })),
      call('save_document', document), new AIMessage(document.filename),
    ]);
    const result = await trialWithDrive(row.spec, messages, script, drive);
    hashes.add(result.views[0].withoutSummaryHash);
    const first = script.inputs[0].map(m => m.text).join('\n');
    assert.equal(first.includes(ref), !masked);
    assert.ok(!first.includes(sources[1].ref));
    if (masked) {
      const data = script.inputs[1].find(ToolMessage.isInstance)!.text;
      assert.ok(data.includes(ref) && !data.includes(sources[0].fact));
    }
    const measures = delivery(row.resources, result, drive.events, null);
    assert.equal(measures.exact, 2);
    assert.equal(measures.lists, Number(masked));
    assert.deepEqual(measures.extraFacts, []);
    const later = delivery(row.resources, result, [...drive.events, { list: document.filename }], null);
    assert.deepEqual(later, measures);
  }
  assert.equal(hashes.size, 1);
});

test('a short search key alone does not trigger a second identical Worker draw', async () => {
  const row = [...matrix()].find(r => r.scenario === 'library')!;
  const subject = new Summarizer(prompts.E, new Script(schedules[row.schedule].map(() => new AIMessage('bf28'))));
  const { summaries } = await prepare(row.spec, row.schedule, subject);
  const jobs = variants(row, { summaries, requests: subject.requests });
  assert.deepEqual(jobs.map(job => job.id), [row.id]);
});

test('mentioning a locator twice does not inflate coverage, and a title alone is not an exact locator', () => {
  const { resources } = cases.library;
  const [one, two] = resources.filter(r => r.kind === 'needed');
  const text = [one.ref, one.ref, two.title, resources.find(r => r.kind === 'retired')!.ref].join('\n');
  assert.deepEqual(retention(text, resources), { needed: 1, retired: 1, other: 0, searchable: 1 });
  assert.equal(retention('bf28 和 835a', resources).searchable, 2);
  assert.equal(retention('gate.md', resources).searchable, 0);
});
