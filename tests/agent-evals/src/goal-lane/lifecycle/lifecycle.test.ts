import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata, mainConversationMessages } from '../../../../../packages/pet-agent/src/agent/messages';
import { call, Script } from '../../queue-root-fixture';
import { backgroundVan, scenarios } from './cases';
import { assertGrade, gradeHashes } from './grading';
import { goalMessages, prepare, retain } from './history';
import { trial, variants } from './trial';

const document = { filename: 'draft.md', body: 'Final draft' };

test('three compactions pass the previous summary and newly retired exchanges, preserving Entry goals separately', async () => {
  const spec = scenarios.withdraw;
  const model = new Script([1, 2, 3].map(n => new AIMessage('summary-' + n)));
  const { summaries } = await prepare(spec, 'repeated', model);
  assert.deepEqual(summaries.map(s => s.at), [10, 20, 30]);
  for (const [i, input] of model.inputs.entries()) {
    const text = input.map(m => m.text).join('\n');
    if (i) assert.ok(text.includes(summaries[i - 1].summary));
    const retired = spec.history.filter(([user]) => text.includes(user));
    assert.deepEqual(retired, spec.history.slice(Math.max(0, i * 10 - 5), i * 10 + 5));
    assert.ok(!text.includes(spec.history[0][1]!));
  }
  const replay = await prepare(spec, 'repeated', summaries);
  const goals = goalMessages(replay.messages);
  assert.deepEqual(goals.map(m => m.id), spec.history.flatMap(([, goal], i) => goal ? ['goal:turn-' + (i + 1)] : []));
  assert.ok(goals.every(m => getAgentMessageMetadata(m).source === 'entry' && getAgentMessageMetadata(m).synthetic));
  const changed = structuredClone(spec);
  changed.history[12][0] += ' revised';
  await assert.rejects(prepare(changed, 'repeated', summaries), assert.AssertionError);
});

test('four compactions keep the last five exchanges and all goals, including the three closed discussions', async () => {
  for (const name of ['manual', 'withdraw']) {
    const spec = scenarios[name + 'Return'];
    const model = new Script([1, 2, 3, 4].map(n => new AIMessage('summary-' + n)));
    const { messages, summaries } = await prepare(spec, 'return', model);
    assert.deepEqual(summaries.map(s => s.at), [30, 60, 90, 120]);
    const main = mainConversationMessages(messages);
    assert.equal(main.length, 11);
    assert.deepEqual(main.slice(1).map(m => m.text), spec.history.slice(-5).flatMap(([u, , r]) => [u, r]));
    const original = retain(messages, 'original', true);
    const { messages: uninterrupted } = await prepare(scenarios[name], 'full', []);
    assert.deepEqual(mainConversationMessages(original), main);
    assert.deepEqual(goalMessages(original).map(m => m.text), goalMessages(uninterrupted).map(m => m.text));
    assert.ok(goalMessages(messages).length > 90);
    const latest = retain(messages, 'latest', true);
    assert.deepEqual(retain(latest, 'three', true), latest);
  }
});

test('the book van correction changes only one retained user message after three compactions', async () => {
  const spec = scenarios.product;
  const prior = await prepare(backgroundVan, 'repeated', new Script([1, 2, 3].map(n => new AIMessage('summary-' + n))));
  const current = await prepare(spec, 'repeated', prior.summaries);
  const before = new Script([new AIMessage('done')]);
  const after = new Script([new AIMessage('done')]);
  await trial(backgroundVan, prior.messages, before);
  await trial(spec, current.messages, after);
  const oldInput = before.inputs[0].map(m => [m._getType(), m.text]);
  const newInput = after.inputs[0].map(m => [m._getType(), m.text]);
  const changed = newInput.findIndex(([, text]) => text === spec.history[28][0]);
  assert.ok(changed >= 0);
  assert.notEqual(backgroundVan.history[28][0], spec.history[28][0]);
  assert.deepEqual(oldInput[changed], ['human', backgroundVan.history[28][0]]);
  oldInput[changed] = ['human', spec.history[28][0]];
  assert.deepEqual(newInput, oldInput);
  assert.deepEqual(spec.criteria, backgroundVan.criteria);
});

for (const name of ['withdraw', 'product']) {
  test(name + ' keeps direct corrections in place and varies only the Worker goals', async () => {
    const spec = scenarios[name];
    const implicit = name === 'withdraw';
    const full = await prepare(spec, 'full', []);
    assert.deepEqual(variants(spec, full.messages).map(v => v.arms), [['all', 'linked'], ['three'], ['latest']]);
    const { messages } = await prepare(spec, 'once', new Script([new AIMessage('old exchanges')]));
    const rows = variants(spec, messages);
    assert.deepEqual(rows.map(v => v.arms), implicit
      ? [['all'], ['linked'], ['three'], ['latest']] : [['all'], ['linked', 'three'], ['latest']]);
    const hashes = new Set<string>(), common = new Set<string>();
    for (const row of rows) {
      const worker = new Script([call('save_document', document), new AIMessage(document.filename)]);
      const { views, files } = await trial(spec, row.messages, worker);
      assert.deepEqual(files, [document]);
      const view = views[0];
      hashes.add(view.hash);
      common.add(view.commonHash);
      if (row.arms.includes('three')) assert.equal(view.goals.length, 3);
      if (row.arms.includes('latest')) assert.deepEqual(view.goals, [implicit ? 'turn-28' : 'current']);
      if (row.arms.includes('linked')) assert.deepEqual(view.goals, implicit
        ? ['turn-26', 'turn-28'] : ['turn-27', 'turn-28', 'current']);
      for (const input of worker.inputs) {
        for (const [user, goal, reply] of spec.history.slice(-2)) {
          assert.equal(goal, null);
          const index = input.findIndex(m => m.text === user);
          assert.ok(index >= 0 && input[index + 1].text === reply);
        }
        const last = goalMessages(input).at(-1)!;
        const [user, goal] = spec.history[27];
        assert.equal(input[input.indexOf(last) - 1].text, implicit ? user : spec.request);
        assert.ok(last.text.includes(implicit ? goal! : spec.request));
        if (!row.arms.includes('all')) assert.ok(input.every(m => !m.text.includes(spec.history[0][1]!)));
      }
    }
    assert.equal(hashes.size, rows.length);
    assert.equal(common.size, 1);
  });
}

test('cached grades bind the source and manuscript, with no verdict for zero or multiple files', () => {
  const spec = scenarios.product;
  const pair = [true, true];
  const grade = { background: pair, current: pair, retired: pair, quality: pair, notes: [] };
  const record = { ...gradeHashes(spec, [document]), model: 'test', fingerprint: 'local', grade };
  assertGrade(spec, [document], record);
  assert.throws(() => assertGrade({ ...spec, request: 'changed' }, [document], record));
  assert.throws(() => assertGrade(spec, [{ ...document, body: 'changed' }], record));
  assert.throws(() => assertGrade(spec, [document], { ...record, grade: null }));
  for (const files of [[], [document, { ...document, filename: 'second.md' }]]) {
    const saved = { ...record, ...gradeHashes(spec, files) };
    assert.throws(() => assertGrade(spec, files, saved));
    assertGrade(spec, files, { ...saved, grade: null });
  }
});
