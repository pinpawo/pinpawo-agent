import './query-root-hooks';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import type { Trial } from './query-root-tools';

const { readPublishedNotes } = await import('../../../../packages/pet-agent/src/agent/messages/evidence');
const { trial } = await import('./query-root-tools');
const { petCase, runPetRoot } = await import('./pet-root');
const { petHostContext } = await import('./pet-host');
const { call, dispatch, Script } = await import('../queue-root-fixture');

test('the Root comparison isolates optional lookup without replacing the real Host or Worker', async () => {
  const context = await petHostContext();
  const limits = { contextWindowTokens: 1_000_000, generationReserveTokens: 384_000,
    subagentContextWindowTokens: 1_000_000, subagentGenerationReserveTokens: 384_000 };
  const seed = 'root-query';
  const { task } = petCase('gap', seed);
  const { request, required: [proof] } = task.reviseEvidence('gap');
  const rows = await Promise.all((['A', 'B'] as const).map(async arm => {
    const state: Trial = { arm, bindings: [] };
    const action = call('read_manifest', { cursor: task.cursors[5] });
    action.content = 'Checking the revised manifest page.';
    // Close the old work and run a separate check. Entry still sees it natively,
    // while the next boundary can search the retired deliveries.
    const model = new Script([call('plan_request', { goal: request }), ids => call('update_plan', {
      remove: [ids.manifest, ids.registry], add: [{ capability: 'manifest', objective: 'Check the revision.' }],
    }), dispatch('manifest'), action,
      new AIMessage(proof), ...(arm === 'B' ? [call('query_agent_messages', { kind: 'delivery', detail: 'full' })] : []),
      new AIMessage('OK')]);
    const result = await trial.run(state, () => runPetRoot('gap', seed, model, context, limits, limits));
    assert.equal(result.finalText, 'OK');
    const last = model.inputs.at(-1)!;
    const [direct] = readPublishedNotes(last);
    assert.equal(direct.message.content, action.text);
    assert.equal(direct.results.length, 1);
    assert.equal(direct.results[0].tool_call_id, action.tool_calls![0].id);
    assert.ok(direct.results[0].content.includes(proof));
    const record = last.find(m => m.name === 'query_agent_messages');
    assert.equal(!!record, arm === 'B');
    if (record) {
      const { records } = JSON.parse(record.text);
      assert.equal(records.length, 2);
      assert.deepEqual(records.map((r: { capability: string }) => r.capability), ['registry', 'manifest']);
      assert.ok(records.every((r: { period: string }) => r.period === 'previous'));
      assert.ok(!record.text.includes(proof));
    }
    assert.ok(state.bindings.length >= 2);
    assert.equal(state.bindings[0].history, false);
    assert.equal(state.bindings.at(-1)?.history, arm === 'B');
    return state.bindings.map(b => b.schema);
  }));
  assert.deepEqual(rows[0], rows[1]);
});
