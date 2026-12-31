import './publication-hooks';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';

const { withPublication } = await import('./publication-tools');
const { petCase, runPetRoot } = await import('./pet-root');
const { petHostContext } = await import('./pet-host');
const { call, dispatch, Script } = await import('../queue-root-fixture');

class Probe extends Script {
  lookup = false;
  bindTools(tools: object[] = []) {
    this.lookup ||= tools.some(tool => 'name' in tool && tool.name === 'query_agent_messages');
    return this;
  }
}

test('publication reaches only the current Supervisor decision and preserves independent lookup', async () => {
  const context = await petHostContext();
  const limits = { contextWindowTokens: 1_000_000, generationReserveTokens: 384_000,
    subagentContextWindowTokens: 1_000_000, subagentGenerationReserveTokens: 384_000 };
  const seed = 'publication-view';
  const { task } = petCase('gap', seed);
  const { request, required: [proof] } = task.reviseEvidence('gap');
  await Promise.all((['A', 'B', 'C', 'D'] as const).map(async arm => {
    const action = call('read_manifest', { cursor: task.cursors[5] });
    action.content = 'Checking the revised manifest page.';
    const model = new Probe([call('plan_request', { goal: request }), ids => call('update_plan', {
      remove: [ids.manifest, ids.registry],
      add: ['manifest', 'registry'].map(capability => ({ capability, objective: 'Recheck ' + capability })),
    }), dispatch('manifest'), action,
      new AIMessage(proof), ...(arm === 'B' ? [] : [call('query_agent_messages')]),
      dispatch('registry'), new AIMessage('Done.'), new AIMessage('OK')]);
    const selected: string[] = [];
    const result = await withPublication(arm, async (messages, draft, id, lane) => {
      assert.equal(lane, draft === proof ? 'capability:manifest' : 'capability:registry');
      assert.equal(messages[0].type, 'system');
      assert.ok(!selected.includes(id));
      selected.push(id);
      if (draft !== proof) return [];
      assert.ok(messages.some(m => m.name === 'read_manifest' && m.text.includes(proof)));
      return [arm];
    }, () => runPetRoot('gap', seed, model, context, limits, limits));
    assert.equal(result.finalText, 'OK');
    assert.equal(selected.length, arm === 'A' ? 0 : 2);
    assert.equal(model.lookup, arm !== 'B');
    const views = model.inputs.map(input => input.filter(m => m.name === 'delegate_capability')
      .flatMap(m => JSON.parse(m.text).worker_progress ?? []));
    assert.deepEqual(views.flat(), arm === 'A' ? [] : arm === 'B' ? [arm] : [arm, arm]);
    assert.deepEqual(views.slice(-2), [[], []]);
  }));
});
