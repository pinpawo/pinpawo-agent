import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { deliveryCases, deliveryFixture, deliveryGroups, evaluateDelivery, scoreDelivery } from './worker-deliveries';

class Script extends BaseChatModel {
  inputs: BaseMessage[][] = [];
  constructor(private readonly fixture: ReturnType<typeof deliveryFixture>) { super({}); }
  _llmType() { return 'delivery-script'; }
  toolCounts: number[] = [];
  bindTools(tools: unknown[]) { this.toolCounts.push(tools.length); return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const message = this.fixture.lookup && this.inputs.length === 1
      ? new AIMessage({ content: '', tool_calls: [{ id: 'live', name: 'lookup_sample', args: { sample: 'MERCURY' } }] })
      : new AIMessage(this.fixture.expected.join('|'));
    return { generations: [{ message, text: message.text }] };
  }
}

for (const scenario of deliveryCases) test('only the delivery section changes for ' + scenario, async () => {
  const f = deliveryFixture(scenario);
  const before = JSON.stringify(f.history);
  const hashes = new Set<string>();
  for (const group of deliveryGroups) {
    const model = new Script(f);
    const row = await evaluateDelivery(model, f, group);
    assert.equal(row.passed, true, JSON.stringify(row));
    assert.equal(row.view, true);
    assert.ok(model.toolCounts.includes(1));
    hashes.add(row.inputHash);
    const [input] = model.inputs;
    const system = input.filter(SystemMessage.isInstance).map(m => m.text).join('\n');
    if (f.directory.length) assert.equal(system.includes(JSON.stringify(f.directory)), group !== 'C');
    assert.equal(input.filter(ToolMessage.isInstance).length, scenario === 'handoff' ? 1 : 0);
    if (f.lookup) assert.equal(model.inputs[1].at(-1)?.text, f.live);
    assert.equal(JSON.stringify(f.history), before);
  }
  assert.equal(hashes.size, 1);
});

test('unnecessary reads, reversed codes, extra candidates and a stale code cannot earn full credit', () => {
  const f = deliveryFixture('combined');
  const [fresh, old] = f.expected;
  assert.equal(scoreDelivery(f, old + '|' + fresh, ['MERCURY']).codes, false);
  assert.equal(scoreDelivery(f, fresh + '|' + old + '|' + old, ['MERCURY']).codes, false);
  assert.equal(scoreDelivery(f, old, ['MERCURY']).codes, false);
  assert.equal(scoreDelivery(f, fresh + '|' + old, []).action, false);
  assert.equal(scoreDelivery(f, fresh + '|' + old, ['MERCURY', 'MERCURY']).action, false);
  const reuse = deliveryFixture('reuse');
  assert.equal(scoreDelivery(reuse, reuse.expected[0], ['MERCURY']).action, false);
});

test('the retrieval-only probe removes lookup for every group and rejects a live request', async () => {
  const history = deliveryFixture('revision');
  const fresh = deliveryFixture('fresh');
  for (const group of deliveryGroups) {
    const model = new Script(history);
    const row = await evaluateDelivery(model, history, group, true);
    assert.equal(row.passed, true, JSON.stringify(row));
    assert.ok(model.toolCounts.every(count => count === 0));
    assert.equal(row.turns, 1);
    await assert.rejects(evaluateDelivery(model, fresh, group, true));
  }
});
