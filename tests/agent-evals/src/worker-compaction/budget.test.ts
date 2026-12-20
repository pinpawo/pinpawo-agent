import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
// Install the same per-process adapter as the live eval before loading Root.
import './eval';
const { Script, call } = await import('../queue-root-fixture');
const { run } = await import('./run');
const { shorten } = await import('./budget');
const { fixture } = await import('./fixture');

test('B and D enter the same first cut with the same receipt; only D takes the original text-only handoff', async () => {
  const snapshot = {};
  const pages = fixture('multi', 'start').cursors;
  const modelB = new Script([new AIMessage('frozen-summary'),
    call('read_manifest', { cursor: pages[6] }), new AIMessage('partial'), new AIMessage('reply')]);
  const modelD = new Script([new AIMessage('partial'), new AIMessage('reply')]);
  const b = await run('B', 'multi', 'start', modelB, snapshot);
  const d = await run('D', 'multi', 'start', modelD, snapshot);
  assert.deepEqual(b.effects, d.effects);
  assert.equal(b.effects.length, 1);
  assert.ok(modelB.inputs[0].some(m => m.text.includes(b.effects[0].receipt)));
  assert.equal(b.frozen, d.frozen);
  assert.equal(b.cuts[0].summary, d.cuts[0].summary);
  assert.equal(b.cuts[0].iteration, 8);
  for (const view of [modelB.inputs[1], modelD.inputs[0]]) {
    assert.equal(view.filter(m => m.text.includes('frozen-summary')).length, 1);
    assert.ok(view.some(m => ToolMessage.isInstance(m) && m.text.includes(pages[5])));
  }
  assert.deepEqual([b.finalCalls, d.finalCalls], [0, 1]);
  assert.deepEqual([b.reads, d.reads], [7, 6]);
  assert.equal(b.delegations, 1);
});

test('multiple private summaries retain the previous summary and the latest complete batch', async () => {
  const briefing = new HumanMessage({ id: 'briefing', content: 'task' });
  const exchange = (i: string) => {
    const request = call('read_manifest');
    return [request, new ToolMessage({ tool_call_id: request.tool_calls![0].id!, name: 'read_manifest', content: i })];
  };
  const batch = call('read_manifest');
  const write = call('register_shipment').tool_calls![0];
  batch.tool_calls!.push(write);
  const latest = [batch,
    new ToolMessage({ tool_call_id: batch.tool_calls![0].id!, name: 'read_manifest', content: 'latest' }),
    new ToolMessage({ tool_call_id: write.id!, name: 'register_shipment', content: 'receipt' })];
  const model = new Script([new AIMessage('first-marker'), new AIMessage('second-marker')]);
  const first = await shorten(briefing, [...exchange('initial'), ...exchange('recent')], model, false, 8100, {});
  const second = await shorten(briefing, [...first!.view, ...latest], model, false, 8100, {});
  assert.ok(model.inputs[1].some(m => m.text.includes('first-marker')));
  assert.deepEqual(second?.view.slice(1), latest);
  assert.notEqual(second?.view[0].id, briefing.id);
  const raw = [...exchange('old'), ...latest, ...exchange('new')];
  const edited = await shorten(briefing, raw, model, true, 8100, {});
  assert.notEqual(edited?.view[1].text, 'old');
  assert.equal(raw[1].text, 'old');
  assert.equal(edited?.view[4].text, 'receipt');
  assert.deepEqual(edited?.view.slice(-2), raw.slice(-2));
  assert.equal(model.inputs.length, 2);
  assert.equal(await shorten(briefing, latest, model, false, 8100, {}), undefined);
});
