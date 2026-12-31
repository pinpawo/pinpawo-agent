import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import type { Snapshot } from './paired';
import { comparisonText } from '../delegation-receipt';
import './eval';
const { Script, call } = await import('../queue-root-fixture');
const { fixture } = await import('./fixture');
const { probeCarry } = await import('./carry-replay');
const { factPrompts } = await import('./prompts');
const { xmlTextBlock } = await import('../../../../packages/pet-agent/src/prompts/xml');
const { isDelegationBriefingMessage } = await import('../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing');

test('paired comparisons validate the receipt ID and preserve other references and delivery text', () => {
  const name = 'delegate_capability';
  const a = 'delegation-receipt:a', b = randomUUID();
  const payload = (message_id?: string) => JSON.stringify({
    message_id, status: 'returned', delivery: { text: a + ']]>end', reference: { message_id: a } },
  }, null, 2);
  const receipt = (id: string, content = payload(id)) => ({ id, type: 'tool', name, content });
  const project = (id: string, content = payload(id)) =>
    new AIMessage({ id, content: xmlTextBlock('previous_execution', content, ' role="data"') });
  for (const make of [receipt, project]) {
    const original = make(a);
    const compared = comparisonText(original);
    assert.equal(compared, comparisonText(make(b)));
    assert.ok(compared.includes(a));
    assert.ok(compared.includes(JSON.stringify({ message_id: a })));
    assert.notEqual(compared, comparisonText(make(a, payload(a).replace('end', 'changed'))));
    assert.throws(() => comparisonText(make(a, payload(b))), /Mismatched delegation receipt/);
    assert.throws(() => comparisonText(make(a, payload())), /Mismatched delegation receipt/);
    assert.throws(() => comparisonText(make(b, payload())), /Mismatched delegation receipt/);
    assert.deepEqual(original, make(a));
  }
  for (const other of [receipt('refused', 'Unavailable.'), receipt('refused', '{"error":true}'),
    { ...receipt(a), name: 'query_agent_messages' }, project('ordinary', 'not an execution')]) {
    assert.equal(comparisonText(other), other.content);
  }
});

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
    assert.equal(result.firstStatus, 'stopped');
    assert.equal(result.cuts, 3);

    const neutral = arm === 'B' || arm === 'D';
    const status = neutral ? { delivery: null } : { status: result.firstStatus, delivery: null, stopReason: 'subagent_context_limit_reached' };
    const workers = model.inputs.filter(ms => ms[0].type === 'system');
    const receipt = workers[0].find(m => m.text.startsWith('<previous_execution '));
    assert.ok(receipt?.id);
    const previous = xmlTextBlock('previous_execution', JSON.stringify({ ...status, message_id: receipt.id }),
      neutral ? ' role="data"' : ' role="data" status="error"');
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

test('the same receipt can fall on either side of a boundary shared by the summarizer and Worker', async () => {
  const snapshot: Snapshot = {};
  const receipts = new Set<string>();
  for (const scenario of ['late', 'current'] as const) {
    let plain: string[] = [];
    let marked: string[] = [];
    for (const arm of ['D', 'E', 'F'] as const) {
      const model = new Script([
        ...(snapshot.summary ? [] : [new AIMessage('prior-summary')]),
        new AIMessage('first-recap'), new AIMessage('second-recap'), new AIMessage('stop'),
      ]);
      const result = await probeCarry('mirror', scenario, 'tail', model, snapshot, 13000, factPrompts.direct,
        { arm, twoCuts: true, askAttribution: true });
      assert.equal(result.nextWrites, scenario === 'current' ? 1 : 0);
      assert.equal(result.effects.length, 3);
      const receipt = result.effects[2].receipt;
      receipts.add(receipt);
      const [first, second, worker] = model.inputs.slice(-3);
      const text = first[0].text;
      const briefing = worker.find(isDelegationBriefingMessage);
      assert.ok(briefing && text.includes(briefing.text));
      assert.ok(text.includes(receipt));
      assert.equal(text.indexOf(receipt) < text.indexOf(briefing.text), scenario === 'late');
      assert.equal(second[0].text.includes(receipt), scenario === 'late');
      assert.ok(second[0].text.includes('first-recap'));
      const view = worker.map(comparisonText);
      if (arm === 'D') plain = view;
      if (arm === 'E') {
        assert.deepEqual(view, plain);
        marked = [text, second[0].text];
      }
      if (arm === 'F') {
        assert.deepEqual([text, second[0].text], marked);
        const start = view.indexOf(result.summary) - 1;
        const end = worker.indexOf(briefing) - 1;
        assert.ok(start >= 0 && end > start);
        assert.deepEqual(view.filter((_, i) => i !== start && i !== end), plain);
        for (const recap of marked) {
          assert.ok(recap.includes(view[start]) && recap.includes(view[end]));
          assert.ok(recap.includes(result.summary));
          assert.ok(recap.indexOf(view[start]) < recap.indexOf(result.summary));
          assert.ok(recap.indexOf(view[end]) > recap.indexOf(result.summary));
          assert.ok(recap.indexOf(view[end]) < recap.indexOf(briefing.text));
        }
      }
    }
  }
  assert.equal(receipts.size, 1);
});
