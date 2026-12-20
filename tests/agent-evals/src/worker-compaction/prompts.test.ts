import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import './eval';
import { variants } from './prompts';
const { Script } = await import('../queue-root-fixture');
const { run } = await import('./run');
const { replay } = await import('./frozen');
const { product } = await import('./products');

test('every prompt arm sees the same history, with only the last tool exchange outside each summary', async () => {
  const seed = 'doc';
  const { targets, batches } = product('document', seed);
  const hashes = new Set<string>();
  for (const variant of variants) {
    const model = new Script(['alpha', 'beta', 'gamma', 'no result'].map(t => new AIMessage(t)));
    const result = await replay('document', seed, model, variant);
    hashes.add(result.frozen);
    assert.equal(result.passed, false);
    assert.equal(model.inputs.length, 4);
    const inputs = model.inputs.map(messages => messages.map(m => m.text).join(' '));
    assert.ok(inputs[0].includes(targets[0].ref) && inputs[0].includes(targets[0].fact));
    assert.ok(inputs[1].includes('alpha') && !inputs[1].includes(targets[0].fact));
    assert.ok(inputs[2].includes('beta') && inputs[2].includes(targets[1].fact));
    assert.ok(inputs[3].includes('gamma') && !inputs[3].includes(targets[1].fact));
    const latest = model.inputs[3].filter(ToolMessage.isInstance);
    assert.deepEqual(latest.map(m => m.text), [batches[2].at(-1)!.text]);
  }
  assert.equal(hashes.size, 1);
});

test('a private receipt is recorded against its actual delegation independently of summary and public delivery', async () => {
  const hashes = new Set<string>();
  for (const variant of variants) {
    const model = new Script(['summary without receipt', 'delivery', 'final'].map(t => new AIMessage(t)));
    const row = await run('B', 'multi', 'shared', model, {}, variant);
    hashes.add(row.frozen!);
    assert.equal(row.cuts.length, 1);
    assert.equal(row.effects.length, 1);
    const { receipt } = row.effects[0];
    const owner = row.executions[0].id;
    assert.equal(row.owners![receipt], owner);
    assert.deepEqual(row.inputs, [{ id: owner, issued: [receipt], visible: [] }]);
    assert.equal(row.passed, false);
  }
  assert.equal(hashes.size, 1);
});
