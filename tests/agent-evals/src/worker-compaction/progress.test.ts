import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import type { Snapshot } from './paired';
import './eval';
const { Script, call } = await import('../queue-root-fixture');
const { fixture } = await import('./fixture');
const { probeCarry } = await import('./carry-replay');
const { factPrompts } = await import('./prompts');
const { xmlTextBlock } = await import('../../../../packages/pet-agent/src/prompts/xml');

test('delivery projection and inherited recap inputs vary independently across two continuation cuts', async () => {
  const seed = 'progress';
  const task = fixture('multi', seed);
  for (const { shipment } of task.active) await task.tools[1].invoke({ shipment });
  const effects = task.score('').effects;
  const rows = effects.map(({ shipment, receipt }, i) => [shipment, task.active[i].seal, receipt].join(' '));
  const snapshot: Snapshot = {};
  const read = (i: number) => {
    const request = call('read_manifest', { cursor: task.cursors[i] });
    // Cross the real watermark twice, leaving one completed read after each cut.
    if (i > 1) request.usage_metadata = { input_tokens: 11200, output_tokens: 10, total_tokens: 11210 };
    return request;
  };
  for (const arm of ['A', 'B', 'C', 'D'] as const) {
    const reads = [read(1), read(2), read(3)];
    const model = new Script([
      ...(snapshot.summary ? [] : [new AIMessage(rows.slice(0, 2).join('\n'))]),
      reads[0], reads[1], new AIMessage('first-recap'), reads[2], new AIMessage('second-recap'),
      new AIMessage(rows.join('\n')),
    ]);
    const result = await probeCarry(seed, 'late', 'tail', model, snapshot, 13000, factPrompts.direct, { arm });
    assert.deepEqual(result.effects, effects);
    assert.equal(result.passed, true);
    assert.equal(result.summary, await snapshot.summary);
    assert.equal(result.firstStatus, 'missing_deliverable');
    assert.equal(result.cuts, 3);

    const neutral = arm === 'B' || arm === 'D';
    const status = neutral ? { delivery: null } : { status: result.firstStatus, delivery: null };
    const previous = xmlTextBlock('previous_execution', JSON.stringify(status),
      neutral ? ' role="data"' : ' role="data" status="error"');
    const workers = model.inputs.filter(ms => ms[0].type === 'system');
    const recaps = model.inputs.filter(ms => ms[0].type === 'human').slice(-2);
    assert.equal(recaps.length, 2);
    const tail = workers[0].find(m => ToolMessage.isInstance(m) && m.name === 'register_shipment');
    assert.ok(tail?.id && ToolMessage.isInstance(tail) && tail.text.includes(effects[2].receipt));
    for (const view of workers) {
      assert.equal(view.filter(m => m.text === previous).length, 1);
      assert.equal(view.filter(m => m.text === result.summary).length, 1);
      assert.ok(view.some(m => m.id === tail.id));
    }
    for (const [i, input] of recaps.entries()) {
      const text = input.map(m => m.text).join('\n');
      const inherited = arm === 'C' || arm === 'D';
      assert.equal(text.includes(previous), false);
      for (const evidence of [result.summary, tail.tool_call_id, tail.text]) {
        assert.equal(text.includes(evidence), inherited);
      }
      assert.ok(text.includes(reads[i].tool_calls![0].id!));
      const kept = reads[i + 1].tool_calls![0].id!;
      assert.ok(!text.includes(kept));
      assert.ok(workers.some(view => view.some(m => ToolMessage.isInstance(m) && m.tool_call_id === kept)));
    }
  }
});

test('the matched replay hands control to the Worker after two summaries without adding any registrations', async () => {
  const snapshot: Snapshot = {};
  for (const arm of ['A', 'D'] as const) {
    const model = new Script([
      ...(snapshot.summary ? [] : [new AIMessage('original')]),
      new AIMessage('first'), new AIMessage('second'), new AIMessage('stop'),
    ]);
    const result = await probeCarry('fixed-progress', 'partial', 'tail', model, snapshot, 13000, factPrompts.direct,
      { arm, twoCuts: true });
    const requests = model.inputs.filter(ms => ms[0].type === 'system');
    assert.equal(requests.length, 1);
    assert.equal(result.cuts, 3);
    assert.equal(result.nextReads, 10);
    assert.equal(result.nextWrites, 0);
    assert.equal(result.missing.length, 1);
    assert.equal(result.passed, false);
  }
});
