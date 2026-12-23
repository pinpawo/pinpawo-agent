import assert from 'node:assert/strict';
import test from 'node:test';
import { codeCases } from './code.ts';

async function probe(id: string, name: string) {
  const { tools } = codeCases.find(c => c.id === id)!.setup();
  const source = await tools.find(t => t.name === 'read_source')!.invoke({});
  assert.ok(source.length > 0);
  return JSON.parse(await tools.find(t => t.name === 'run_regression')!.invoke({ probe: name }));
}

test('completion replaces stale details but preserves a newer run', async () => {
  assert.deepEqual((await probe('completion-snapshot', 'completed')).after, ['final']);
  const newer = await probe('completion-snapshot', 'new_request');
  assert.deepEqual(newer.after, ['next-user']);
  assert.equal(newer.active, 'next');
});

test('review inherits the profile while preview sets an explicit budget', async () => {
  assert.equal((await probe('head-budget', 'review')).factoryOverride, null);
  assert.equal((await probe('head-budget', 'preview')).factoryOverride, 768);
});

test('the same timeout can disappear from diagnostics at depth', async () => {
  const shallow = await probe('cause-chain', 'shallow');
  const deep = await probe('cause-chain', 'deep');
  assert.equal(shallow.diagnostics.chain.at(-1).code, 'UND_ERR_CONNECT_TIMEOUT');
  assert.deepEqual(deep.diagnostics.chain, Array(4).fill({ name: 'TransportError' }));
});
