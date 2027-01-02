import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation';
import { call, dispatch, Script } from '../queue-root-fixture';
import { fixture } from './fixture';
import { runStress } from './publication-stress';

test('a continuation reads both published registrations in its briefing without unannotated calls', async () => {
  const seed = 'publication-history';
  const task = fixture('multi', seed);
  const { required } = task.reviseEvidence('correction');
  const model = new Script([call('continue'), dispatch('freight'),
    call('read_manifest', { cursor: task.cursors[10] }), call('register_shipment', { shipment: required[0] }),
    new AIMessage(required.join(' ')), new AIMessage(required.join(' '))]);
  const result = await runStress('revised', seed, model, {},
    { contextWindowTokens: 1_000_000, subagentContextWindowTokens: 1_000_000 });
  assert.equal(result.sameItem, true);
  assert.equal(result.priorWrites, 2);
  const firstView = model.inputs[2];
  const briefing = firstView.find(isDelegationBriefingMessage);
  for (const { receipt } of result.effects.slice(0, 2)) {
    assert.ok(briefing?.text.includes(receipt));
    assert.equal(firstView.filter(m => m.text.includes(receipt)).length, 1);
  }
  assert.ok(!firstView.some(m => ToolMessage.isInstance(m) && m.name === 'register_shipment'));
  assert.ok(firstView.every(m => !m.text.includes(required[0])));
  assert.equal(result.targetRead, true);
  assert.equal(result.rereads, 0);
  assert.deepEqual(result.stale, []);
  assert.deepEqual(result.duplicates, []);
  assert.deepEqual(result.missing, []);
  assert.equal(result.fresh, true);
  assert.equal(result.ledgerAndDetails, false, 'A correct write alone cannot establish a complete delivery');
});
