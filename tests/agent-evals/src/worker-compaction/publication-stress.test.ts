import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, AIMessageChunk, ToolMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { call, dispatch, Script } from '../queue-root-fixture';
import { fixture } from './fixture';
import { runStress } from './publication-stress';

class PreserveReceipts extends Script {
  async invoke(...[input, options]: Parameters<BaseChatModel['invoke']>) {
    if (options?.metadata?.lc_source !== 'summarization') return super.invoke(input, options);
    const text = BaseChatModel._convertInputToPromptValue(input).toChatMessages().map(m => m.text).join('\n');
    return new AIMessageChunk({ content: [...new Set(text.match(/REC-[0-9A-F]{8}/g))].join(' ') || 'No receipt' });
  }
}

test('two Worker compactions leave an earlier receipt in the summary and a later one in a native tool pair', async () => {
  const seed = 'publication-history';
  const task = fixture('multi', seed);
  const { required } = task.reviseEvidence('correction');
  const model = new PreserveReceipts([call('continue'), dispatch('freight'),
    call('read_manifest', { cursor: task.cursors[10] }), call('register_shipment', { shipment: required[0] }),
    new AIMessage(required.join(' ')), new AIMessage(required.join(' '))]);
  const result = await runStress('revised', seed, model, {},
    { contextWindowTokens: 1_000_000, subagentContextWindowTokens: 1_000_000 });
  assert.deepEqual(result.summaryReceiptCounts, [1, 1]);
  assert.equal(result.sameItem, true);
  assert.equal(result.priorWrites, 2);
  const firstView = model.inputs[2];
  const note = firstView.find(m => getAgentMessageMetadata(m).source === 'worker_summary');
  assert.ok(note?.text.includes(result.effects[0].receipt));
  const previous = firstView.filter(ToolMessage.isInstance).filter(m => m.name === 'register_shipment');
  assert.equal(previous.length, 1);
  assert.ok(previous[0].text.includes(result.effects[1].receipt));
  assert.ok(firstView.every(m => !m.text.includes(required[0])));
  assert.equal(result.targetRead, true);
  assert.equal(result.rereads, 0);
  assert.deepEqual(result.stale, []);
  assert.deepEqual(result.duplicates, []);
  assert.deepEqual(result.missing, []);
  assert.equal(result.fresh, true);
  assert.equal(result.ledgerAndDetails, false, 'A correct write alone cannot establish a complete delivery');
});
