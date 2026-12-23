import './identity-hooks';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';

const { petHostContext } = await import('./pet-host');
const { petCase, runPetRoot } = await import('./pet-root');
const { call, dispatch, Script } = await import('../queue-root-fixture');
const { traceSample } = await import('./trace');
const { events } = await import('./worker-crossing');
const { arms, loadDelivery } = await import('./proof-cases');
const { followDelivery } = await import('./proof-supervisor');
const { replaceDelivery } = await import('./handoff-wording');
const { digest } = await import('./supervisor-boundary');

test('replay the exact Host decision, keeping historical receipts distinct from new work', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pet-delivery-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const context = await petHostContext();
  const seed = 'proof';
  const { task } = petCase('plan', seed);
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const receipts = task.score('').effects.map(e => e.receipt);
  const answer = new AIMessage(receipts.join(' '));
  const model = new Script([call('continue'), dispatch('registry'),
    call('register_shipment', { shipment: task.active[2].shipment }), answer, new AIMessage('OK')]);
  const limits = { contextWindowTokens: 1_000_000, generationReserveTokens: 384_000,
    subagentContextWindowTokens: 1_000_000, subagentGenerationReserveTokens: 384_000 };
  const sample = await traceSample(dir, seed, () => runPetRoot('plan', seed, model, context, limits, limits));
  assert.ok(sample.trace);
  const last = events(dir, sample.trace).filter(e => e.event === 'model.start').at(-1)!;
  assert.ok(last.messages);
  writeFileSync(join(dir, seed + '.json'), JSON.stringify({ ...sample, key: seed, model: 'deepseek-v4.1-flash' }));
  const cut = loadDelivery({ source: seed, seq: last.seq, kind: 'claim' }, dir);
  assert.deepEqual(cut.variant('A'), last.messages);
  assert.deepEqual(cut.evidence.fact.match(/REC-[A-F0-9]{8}/g), receipts);
  const schemas = new Set<string | undefined>();
  for (const arm of arms) {
    const input = cut.variant(arm);
    assert.deepEqual(replaceDelivery(input, cut.id, answer.text), last.messages);
    const script = new Script([call('list_work'), arm === 'A' ? dispatch('manifest') : new AIMessage('OK')]);
    const result = await followDelivery(script, input, seed);
    assert.equal(result.selected.length, Number(arm === 'A'));
    assert.equal(digest(script.inputs[0]), digest(input));
    assert.deepEqual(script.inputs[1][0].content, last.messages[0].content);
    schemas.add(result.tools);
  }
  assert.equal(schemas.size, 1);
  const invalid = new AIMessage({ content: '', invalid_tool_calls: [{ name: 'update_plan', args: '{' }] });
  const unresolved = await followDelivery(new Script([invalid]), cut.variant('A'), seed);
  assert.ok('malformed' in unresolved && unresolved.malformed);
  await assert.rejects(followDelivery(new Script([]), cut.variant('A'), seed));
});
