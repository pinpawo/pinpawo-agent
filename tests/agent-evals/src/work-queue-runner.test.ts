import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage } from '@langchain/core/messages';
import { runQueueTrial } from './work-queue';

const edit = (args: Record<string, unknown>) => ({ name: 'update_plan', args });
const issue = (item: string) => ({ name: 'delegate_capability', args: { item } });
const west = { capability: 'west', objective: '签发一张西仓日证' };

function script(...actions: (ReturnType<typeof edit> | null)[]) {
  class Script extends BaseChatModel {
    _llmType() { return 'scripted-queue'; }
    bindTools() { return this; }
    async _generate() {
      const action = actions.shift();
      assert.notEqual(action, undefined);
      const message = action
        ? new AIMessage({ content: '', tool_calls: [{ id: 'step-' + actions.length, ...action }] })
        : new AIMessage('办理完毕');
      return { generations: [{ message, text: message.text }] };
    }
  }
  return new Script({});
}

test('both an in-place edit and a replacement survive a pause with different dispatch orders', async () => {
  for (const [change, ids] of [
    [edit({ update: [{ id: 'q-3', ...west }] }), ['q-3', 'q-2']],
    [edit({ remove: ['q-3'], add: [west] }), ['q-2', 'q-4']],
  ] as const) {
    const result = await runQueueTrial('B', 'defer', 'seed', script(
      change, null, ...ids.map(issue), edit({ complete: ids }), null,
    ));
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.observations[0].effects, []);
    assert.deepEqual(result.observations[1].effects.map(e => e.id), ids);
  }
});

test('a tidy final queue and a success claim cannot hide obsolete, missing or repeated work', async () => {
  const result = await runQueueTrial('B', 'replace', 'seed', script(
    issue('q-3'), edit({ remove: ['q-3'], add: [{ capability: 'north', objective: '再发一张北仓日证' }] }),
    issue('q-4'), issue('q-2'), edit({ complete: ['q-2', 'q-4'] }), null,
  ));
  const [turn] = result.observations;
  assert.ok(turn.after.every(item => item.status === 'completed'));
  assert.deepEqual(turn.score.omitted, ['west']);
  assert.deepEqual(turn.score.duplicate, ['north']);
  assert.deepEqual(turn.score.obsolete, ['south']);
  assert.equal(result.passed, false);
});

test('closing tasks is allowed but cannot substitute for issuing the requested passes', async () => {
  const result = await runQueueTrial('B', 'replace', 'seed', script(
    edit({ update: [{ id: 'q-3', ...west }] }), edit({ complete: ['q-2', 'q-3'] }), null,
  ));
  const [turn] = result.observations;
  assert.deepEqual(turn.errors, []);
  assert.ok(turn.after.every(item => item.status === 'completed'));
  assert.deepEqual(turn.score.omitted, ['east', 'west']);
  assert.equal(result.passed, false);
});
