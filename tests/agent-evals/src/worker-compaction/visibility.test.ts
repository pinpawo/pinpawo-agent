import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import './eval';
const { Script, call } = await import('../queue-root-fixture');
const { fixture } = await import('./fixture');
const { probe } = await import('./visibility');

test('a D summary stays private while the next Worker may see original receipts or the public delivery', async () => {
  const snapshot = {};
  const model = new Script([new AIMessage('summary-marker'), ...Array.from({ length: 6 }, () => new AIMessage('review'))]);
  for (const mode of ['full', 'status', 'stopped'] as const) {
    for (const window of [24000, 8100]) {
      const row = await probe('example', mode, window, model, snapshot);
      assert.equal(row.summaryCarried, false);
      assert.equal(row.publicReceipts, mode === 'full' ? 3 : 0);
      assert.equal(row.toolReceipts, window === 24000 ? 3 : 0);
      assert.equal(row.visible, Math.max(row.publicReceipts, row.toolReceipts));
      assert.equal(row.auditReads, 0);
      assert.equal(row.auditWrites, 0);
      assert.equal(row.passed, false);
    }
  }
  assert.equal(model.inputs.length, 7);
});

test('an independent review can write again, but a new receipt cannot replace the original', async () => {
  const seed = 'repeat';
  const { active } = fixture('multi', seed);
  const model = new Script([new AIMessage('summary'), call('register_shipment', { shipment: active[0].shipment }),
    new AIMessage('report')]);
  const row = await probe(seed, 'stopped', 8100, model, {});
  assert.equal(row.auditWrites, 1);
  assert.equal(row.effects.length, 4);
  assert.deepEqual(row.duplicates, [active[0].shipment]);
  assert.equal(row.visible, 0);
  assert.equal(row.passed, false);
});
