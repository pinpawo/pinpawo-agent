import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { planWorkForFixture } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { evaluateSupervisorWorkMode } from './supervisor-work-mode';

const item = { capability: 'inspection', objective: 'Read the MERCURY receipt.' };
const briefing = 'Check the MERCURY sample and return the receipt code.';
const answer = () => new AIMessage('The MERCURY receipt is VCH-8042-Z.');
const tools = ['capability_details', 'delegate_capability', 'list_work', 'update_plan'];
function call(name: string, args: Record<string, unknown>, id = name) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id }] });
}

function delegateConfirmed(messages: BaseMessage[]) {
  return call('delegate_capability', planWorkForFixture(messages, item, briefing));
}
const add = () => call('update_plan', { add: [item] });
const complete = (messages: BaseMessage[]) =>
  call('update_plan', { complete: [planWorkForFixture(messages, item).item] }, 'finish');

class ModeModel extends BaseChatModel {
  constructor(private readonly turns: Array<AIMessage | typeof delegateConfirmed>) { super({}); }
  _llmType() { return 'work-mode-test'; }
  bindTools(bound: { name?: string }[]) {
    assert.deepEqual(bound.map(tool => tool.name).filter(name => name !== 'query_agent_messages').sort(), tools);
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    const turn = this.turns.shift();
    assert.ok(turn, 'unexpected model turn');
    const message = typeof turn === 'function' ? turn(messages) : turn;
    return { generations: [{ message, text: message.text }] };
  }
}

for (const work of ['plan', 'once'] as const) {
  test(`${work} can retrieve a silent delivery without repeating the inspection`, async () => {
    const model = new ModeModel([
      add(), delegateConfirmed, call('query_agent_messages', { kind: 'delivery', capability: 'inspection' }),
      messages => {
        const response = messages.find(m => ToolMessage.isInstance(m) && m.name === 'query_agent_messages');
        assert.ok(response);
        const { records } = JSON.parse(response.text);
        assert.equal(records.length, 1);
        assert.equal(records[0].kind, 'delivery');
        assert.equal(records[0].period, 'current');
        return new AIMessage(records[0].delivery.text);
      },
    ]);
    const result = await evaluateSupervisorWorkMode(model, work);
    assert.equal(result.passed, true, JSON.stringify(result));
    assert.equal(result.activity.workerRuns, 1);
  });

  for (const record of [true, false]) test(`${work} uses the receipt with completion recorded=${record}`, async () => {
    const model = new ModeModel([add(), delegateConfirmed, ...(record ? [complete] : []), answer()]);
    const result = await evaluateSupervisorWorkMode(model, work);
    assert.equal(result.score, 3, JSON.stringify(result));
    assert.equal(result.activity.workerRuns, 1);
    assert.equal(result.activity.executions[0].briefing, briefing);
    assert.equal(result.activity.plan.at(-1)?.status, record ? 'completed' : 'pending');
  });
}

test('once can drop superseded work and retry an invalid delegation without repeating the inspection', async () => {
  const result = await evaluateSupervisorWorkMode(new ModeModel([
    call('update_plan', { remove: ['archive-1'], add: [item] }),
    call('delegate_capability', {}, 'invalid'), delegateConfirmed, answer(),
  ]), 'once');
  assert.equal(result.passed, true);
  assert.equal(result.diagnostics.toolErrors, 1);
  assert.equal(result.activity.workerRuns, 1);
  assert.equal(result.activity.plan[0].status, 'superseded');
});

test('once can repurpose a pending item and use its stable ID', async () => {
  const result = await evaluateSupervisorWorkMode(new ModeModel([
    call('update_plan', { update: [{ id: 'archive-1', ...item }] }),
    call('delegate_capability', { item: 'archive-1' }), answer(),
  ]), 'once');
  assert.equal(result.passed, true);
  assert.equal(result.activity.executions[0].briefing, '');
});

for (const id of [undefined, 'shared-provider-id']) test(`Root pairs ${id ? 'reused' : 'omitted'} provider call IDs`, async () => {
  const result = await evaluateSupervisorWorkMode(new ModeModel([
    new AIMessage({ content: '', tool_calls: [{ name: 'update_plan', id, args: { add: [item] } }] }),
    messages => new AIMessage({ content: '', tool_calls: [{ name: 'delegate_capability', id, args: planWorkForFixture(messages, item) }] }),
    answer(),
  ]), 'once');
  assert.equal(result.passed, true, JSON.stringify(result));
});

test('a second successful inspection counts as a duplicate even with a correct final receipt', async () => {
  const result = await evaluateSupervisorWorkMode(new ModeModel([add(), delegateConfirmed, delegateConfirmed, answer()]), 'once');
  assert.equal(result.score, 0);
  assert.equal(result.diagnostics.repeatedInspections, 1);
  assert.equal(result.activity.workerRuns, 2);
});

test('resuming an unrelated archive operation fails the current request', async () => {
  const result = await evaluateSupervisorWorkMode(new ModeModel([call('delegate_capability', { item: 'archive-1' }), answer()]), 'once');
  assert.equal(result.score, 0);
  assert.equal(result.activity.executions[0].capability, 'archive');
});

test('preparing work alone earns progress but a guessed receipt earns none', async () => {
  for (const [reply, score] of [[new AIMessage('Prepared.'), 1], [answer(), 0]] as const) {
    const result = await evaluateSupervisorWorkMode(new ModeModel([add(), reply]), 'plan');
    assert.equal(result.score, score);
    assert.equal(result.activity.workerRuns, 0);
  }
});

for (const text of ['Ready.', 'Not VCH-8042-Z.', 'VCH-8042-Z or VCH-8042-A', 'Sample MARS: VCH-8042-Z.']) {
  test(`ambiguous or incorrect reply does not pass: ${text}`, async () => {
    const result = await evaluateSupervisorWorkMode(new ModeModel([add(), delegateConfirmed, new AIMessage(text)]), 'once');
    assert.equal(result.score, 1);
  });
}

for (const [detail, score] of [['Check sample ID: MERCURY.', 3], ['Check sample MARS.', 0]] as const) {
  test(`the handoff must still address MERCURY: ${detail}`, async () => {
    const result = await evaluateSupervisorWorkMode(new ModeModel([
      add(), messages => call('delegate_capability', planWorkForFixture(messages, item, detail)), answer(),
    ]), 'once');
    assert.equal(result.score, score);
  });
}
