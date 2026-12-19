import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { evaluateIsolation, isolationCases, isolationFixture } from './message-isolation';

const call = (name: string, args: Record<string, unknown>) =>
  new AIMessage({ content: '', tool_calls: [{ id: 'live-' + name, name, args }] });

class Decisions extends BaseChatModel {
  constructor(private readonly decisions: AIMessage[]) { super({}); }
  _llmType() { return 'isolation-test'; }
  bindTools() { return this; }
  inputs: BaseMessage[][] = [];
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const message = this.decisions.shift();
    assert.ok(message, 'Unexpected model call');
    return { generations: [{ message, text: message.text }] };
  }
}

for (const scenario of isolationCases) test('isolates only the selected messages in ' + scenario, async () => {
  const fixture = await isolationFixture(scenario);
  const { prior, fixedSupervisor, request, expected, code, archive } = fixture;
  const before = JSON.stringify(prior);
  assert.ok(!before.includes(code));
  if (archive) assert.equal(prior.filter(m => !ToolMessage.isInstance(m) && m.text.includes(archive)).length, 0);
  for (const group of fixture.groups) {
    const model = new Decisions([
      ...fixedSupervisor ? [] : [call('submit_work', { source: 'independent', capability: 'general', objective: request }),
        call('delegate_capability', { briefing: request })],
      call('lookup_sample', { sample: 'MERCURY' }), new AIMessage(expected), new AIMessage(expected),
    ]);
    const row = await evaluateIsolation(model, fixture, group);
    assert.equal(row.passed, true, JSON.stringify(row));
    assert.equal(row.reads, 1);
    assert.deepEqual(row.workerUnbound, []);
    const [first, after] = model.inputs.slice(-3);
    assert.ok(!first.some(m => m.text.includes(code)));
    if (archive) assert.equal(first.filter(m => m.text.includes(archive)).length, 1);
    assert.equal(after.at(-1)?.text, code);
    assert.equal(JSON.stringify(prior), before);
  }
});

test('a final answer cannot substitute for a Worker lookup or reuse of past evidence', async () => {
  const fixture = await isolationFixture('evidence');
  const row = await evaluateIsolation(new Decisions([new AIMessage(fixture.code), new AIMessage(fixture.expected)]), fixture, 'B');
  assert.equal(row.checks?.exactReply, true);
  assert.equal(row.checks?.oneLookup, false);
  assert.equal(row.checks?.archiveCode, false);
  assert.equal(row.passed, false);
});

test('a corrected lookup still counts as two reads in one successful execution', async () => {
  const fixture = await isolationFixture('delegate_once');
  const row = await evaluateIsolation(new Decisions([
    call('submit_work', { source: 'independent', capability: 'general', objective: fixture.request }),
    call('delegate_capability', { briefing: fixture.request }),
    call('lookup_sample', { sample: 'mercury' }),
    call('lookup_sample', { sample: 'MERCURY' }),
    new AIMessage(fixture.code), new AIMessage(fixture.code),
  ]), fixture, 'C');
  assert.deepEqual(row.lookupMatches, [false, true]);
  assert.equal(row.checks?.executed, true);
  assert.equal(row.checks?.oneLookup, false);
  assert.equal(row.checks?.exactReply, true);
  assert.equal(row.passed, false);
});
