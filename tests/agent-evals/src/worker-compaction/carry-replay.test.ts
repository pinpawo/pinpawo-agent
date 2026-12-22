import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import './eval';
const { Script, call } = await import('../queue-root-fixture');
const { fixture } = await import('./fixture');
const { probeCarry } = await import('./carry-replay');

// The script knows the synthetic receipts so we can vary the initial model
// view independently of what the script reports. Live probes have no oracle.
async function receipts(seed: string) {
  const task = fixture('multi', seed);
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  return task.score('').effects.map(({ receipt, shipment }, i) =>
    [shipment, task.active[i].seal, receipt].join(' '));
}

test('only complete post-summary exchanges expose a late registration on the next turn', async () => {
  const seed = 'last-write';
  const rows = await receipts(seed);
  const snapshot = {};
  const model = new Script([new AIMessage(rows.slice(0, 2).join('\n')),
    ...Array.from({ length: 3 }, () => new AIMessage('no details'))]);
  for (const policy of ['base', 'summary', 'tail'] as const) {
    const r = await probeCarry(seed, 'late', policy, model, snapshot);
    assert.equal(r.firstStatus, 'missing_deliverable');
    assert.equal(r.inSummary, 2);
    assert.equal(r.summaryCarried, policy !== 'base');
    assert.equal(r.visible, { base: 0, summary: 2, tail: 3 }[policy]);
    assert.equal(r.toolReceipts, policy === 'tail' ? 1 : 0);
    assert.equal(r.publicReceipts, 0);
    assert.equal(r.nextWrites, 0);
    assert.equal(r.passed, false);
  }
  assert.equal(model.inputs.length, 4);
});

test('the same summary and next action complete unfinished work but duplicate a later write', async () => {
  const seed = 'pending';
  const rows = await receipts(seed);
  const { active, cursors } = fixture('multi', seed);
  const snapshot = {};
  const finish = () => call('register_shipment', { shipment: active[2].shipment });
  const model = new Script([new AIMessage(rows.slice(0, 2).join('\n')),
    new AIMessage('missing'), call('read_manifest', { cursor: cursors.at(-1) }), finish(), new AIMessage(rows.join('\n')),
    finish(), new AIMessage(rows.join('\n'))]);
  const omitted = await probeCarry(seed, 'partial', 'tail', model, snapshot);
  assert.deepEqual(omitted.missing, [active[2].shipment]);
  const completed = await probeCarry(seed, 'partial', 'tail', model, snapshot);
  const repeated = await probeCarry(seed, 'late', 'tail', model, snapshot);
  assert.equal(completed.digest, repeated.digest);
  assert.equal(completed.summary, repeated.summary);
  assert.deepEqual([completed.remaining, repeated.remaining], [1, 0]);
  assert.deepEqual([completed.nextWrites, repeated.nextWrites], [1, 1]);
  assert.equal(completed.passed, true);
  assert.equal(repeated.passed, false);
  assert.deepEqual(repeated.duplicates, [active[2].shipment]);
});

test('raw history takes precedence when it fits and public receipts remain available independently', async () => {
  const seed = 'sources';
  const text = (await receipts(seed)).join('\n');
  const snapshot = {};
  const model = new Script([new AIMessage(text), ...Array.from({ length: 3 }, () => new AIMessage(text))]);
  for (const scenario of ['done', 'public', 'fits'] as const) {
    const r = await probeCarry(seed, scenario, 'summary', model, snapshot);
    assert.equal(r.summaryCarried, scenario !== 'fits');
    assert.equal(r.toolReceipts, scenario === 'fits' ? 3 : 0);
    assert.equal(r.publicReceipts, scenario === 'public' ? 3 : 0);
    assert.equal(r.visible, 3);
    assert.equal(r.passed, true);
  }
});
