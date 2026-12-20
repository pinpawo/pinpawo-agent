import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { Script } from '../../queue-root-fixture';
import { judge } from './judge';

const spec = {
  history: [{ user: 'Earlier request', goal: 'private interpretation', reply: 'Earlier reply' }],
  request: 'Current request', arm: 'private comparison', path: ['private action'],
  criteria: { background: ['a', 'b'], current: ['c', 'd'], retired: ['e', 'f'], quality: ['g', 'h'] },
};
const passed = { background: [true, true], current: [true, true], retired: [true, true], quality: [true, true], notes: [] };

test('judge receives only the conversation, criteria and one delivered document', async () => {
  const model = new Script([new AIMessage(JSON.stringify(passed))]);
  assert.deepEqual(await judge(model, spec, 'Draft'), passed);
  assert.equal(model.inputs.length, 1);
  assert.deepEqual(JSON.parse(model.inputs[0][1].text), {
    history: [{ user: 'Earlier request', reply: 'Earlier reply' }],
    request: spec.request, body: 'Draft', criteria: spec.criteria,
  });
});

test('judge preserves individual failures and their evidence', async () => {
  const result = { ...passed, retired: [false, true], notes: ['retired 1: old offer still present'] };
  const model = new Script([new AIMessage('```json\n' + JSON.stringify(result) + '\n```')]);
  assert.deepEqual(await judge(model, spec, 'Draft'), result);
});

test('malformed verdicts reject after a single call so the caller can retry', async () => {
  for (const bad of ['invalid', { ...passed, current: [true] }, { ...passed, quality: ['false', true] },
    { ...passed, background: [false, true] }, { ...passed, other: true }]) {
    const model = new Script([new AIMessage(JSON.stringify(bad))]);
    await assert.rejects(judge(model, spec, 'Draft'));
    assert.equal(model.inputs.length, 1);
  }
});
