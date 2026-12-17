import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageLane, getAgentMessageRunId, isEntryRoutingMessage, makeToolProtocolSafe } from '../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { delegateOnceInput, onceObjective } from './delegate-once-fixture';
import { buildDelegateOnceHistory } from './delegate-once-history';
import { evaluateDelegateOnce } from './delegate-once';
import { groups } from './delegate-once-views';

const code = 'LOT-CBF03774';
const call = (name: string, args: Record<string, unknown> = {}) => new AIMessage({
  content: '', tool_calls: [{ id: 'current-' + name, name, args }],
});
const success = () => [
  call('delegate_once', { objective: onceObjective }),
  call('submit_work', { source: 'independent', capability: 'general', objective: onceObjective }),
  call('delegate_capability'), new AIMessage(code),
];

class Script extends BaseChatModel {
  inputs: BaseMessage[][] = [];
  bindings: { name?: string; description?: string }[][] = [];
  constructor(private readonly turns: AIMessage[]) { super({}); }
  _llmType() { return 'history-view-test'; }
  bindTools(bound: { name?: string; description?: string }[]) {
    this.bindings.push(bound.map(({ name, description }) => ({ name, description })));
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const message = this.turns.shift();
    assert.ok(message, 'Unexpected model turn');
    return { generations: [{ message, text: message.text }] };
  }
}

const calls = (messages: BaseMessage[]) => messages.filter(AIMessage.isInstance).flatMap(m => m.tool_calls ?? []);
const tools = (messages: BaseMessage[]) => calls(messages).map(c => c.name);

const dispatchReceipts = (messages: BaseMessage[]) => messages.filter(ToolMessage.isInstance)
  .filter(m => m.name === 'delegate_capability');

function assertFacts(messages: BaseMessage[], receipts: ToolMessage[]) {
  for (const receipt of receipts) {
    const fact = messages.find(m => m.id === receipt.id);
    assert.ok(AIMessage.isInstance(fact) && fact.text.includes(receipt.text));
    assert.equal(fact.additional_kwargs.tool_calls, undefined);
  }
}

test('production views keep routing and control history with the owning model', async () => {
  const planHistory = await buildDelegateOnceHistory();
  const original = JSON.stringify(planHistory);
  const routes = calls(planHistory.messages.filter(isEntryRoutingMessage));
  assert.deepEqual(routes.map(c => c.name), ['plan_request', 'continue', 'delegate_once']);
  const deliveries = dispatchReceipts(planHistory.messages);
  assert.equal(deliveries.length, 3);
  const controls = ['submit_work', 'delegate_capability', 'review_current', 'adjust_plan',
    'delegate_capability', 'review_current', 'submit_work', 'delegate_capability'];
  const script = new Script(success());
  const result = await evaluateDelegateOnce(script, 'plan-history', { code, planHistory });
  assert.equal(result.passed, true, JSON.stringify(result));
  const [entry, first, submitted, settled] = script.inputs;
  for (const messages of script.inputs) assert.deepEqual(makeToolProtocolSafe(messages).removedMessageIds, []);
  assert.deepEqual(calls(entry), routes);
  assertFacts(entry, deliveries);
  assert.deepEqual(tools(first), controls);
  assert.deepEqual(tools(submitted), [...controls, 'submit_work']);
  const live = submitted.at(-1);
  assert.ok(ToolMessage.isInstance(live) && live.name === 'submit_work');
  const { executionStatus, guidance, ...item } = JSON.parse(live.text);
  assert.equal(executionStatus, 'not_started');
  assert.ok(typeof guidance === 'string' && guidance.trim());
  for (const prior of first.filter(ToolMessage.isInstance).filter(m => m.name === 'submit_work')) {
    assert.equal(JSON.parse(prior.text).executionStatus, undefined);
    assert.equal(JSON.parse(prior.text).guidance, undefined);
  }
  const saved = settled.find(m => ToolMessage.isInstance(m) && m.tool_call_id === live.tool_call_id);
  assert.ok(ToolMessage.isInstance(saved));
  assert.deepEqual(JSON.parse(saved.text), item);
  assert.deepEqual(tools(settled), ['submit_work', 'delegate_capability']);
  assertFacts(settled, deliveries);
  assert.deepEqual(readCapabilityExecutions(settled).map(e => e.result.delivery?.text), [code]);
  assert.equal(JSON.stringify(planHistory), original);

  const clean = new Script(success());
  assert.equal((await evaluateDelegateOnce(clean, 'clean', { code })).passed, true);
  const systems = (model: Script) => model.inputs.map(messages => messages.filter(SystemMessage.isInstance).map(m => m.content));
  assert.deepEqual(systems(script), systems(clean));
  assert.deepEqual(script.bindings, clean.bindings);
});

test('comparison restores only prior main messages for each selected role', async () => {
  const planHistory = await buildDelegateOnceHistory();
  const raw = Array(3).fill('delegate_capability');
  for (const group of groups) {
    const script = new Script(success());
    const result = await evaluateDelegateOnce(script, 'plan-history', { code, planHistory, group });
    assert.equal(result.passed, true, JSON.stringify(result));
    const [entry, first, submitted, settled] = script.inputs;
    const supervisorView = group === 'C' || group === 'D';
    assert.deepEqual(tools(entry), group === 'B' || group === 'D' ? ['plan_request', 'continue', 'delegate_once'] : raw);
    assert.deepEqual(tools(first), supervisorView ? ['submit_work', 'delegate_capability', 'review_current',
      'adjust_plan', 'delegate_capability', 'review_current', 'submit_work', 'delegate_capability'] : raw);
    assert.deepEqual(tools(submitted), [...tools(first), 'submit_work']);
    assert.deepEqual(tools(settled), [...(supervisorView ? [] : raw), 'submit_work', 'delegate_capability']);
    assert.equal(readCapabilityExecutions(settled).at(-1)?.result.delivery?.text, code);
  }
});

test('only recent complete submissions are replayed to Supervisor, with older and unmatched results as data', async () => {
  const prior = delegateOnceInput('long').messages;
  const deliveries = dispatchReceipts(prior);
  const successful = deliveries.filter(m => m.status === 'success');
  const failed = deliveries.filter(m => m.status === 'error');
  assert.equal(successful.length, 23);
  assert.equal(failed.length, 3);
  const script = new Script(success());
  const result = await evaluateDelegateOnce(script, 'long', { code });
  assert.equal(result.passed, true, JSON.stringify(result));
  const [entry, first, , settled] = script.inputs;
  assertFacts(entry, deliveries);
  assert.deepEqual(tools(first), Array(4).fill(['submit_work', 'delegate_capability']).flat());
  assert.deepEqual(dispatchReceipts(first).map(m => m.tool_call_id), successful.slice(-4).map(m => m.tool_call_id));
  assertFacts(first, [...successful.slice(0, -4), ...failed]);
  assertFacts(settled, deliveries);
  assert.deepEqual(tools(settled), ['submit_work', 'delegate_capability']);
});

test('a settled independent delivery without its submission is evidence but not a dispatch example', async () => {
  const history = await buildDelegateOnceHistory();
  const receipt = dispatchReceipts(history.messages).at(-1)!;
  const messages = history.messages.filter(m => getAgentMessageRunId(m) !== getAgentMessageRunId(receipt)
    || getAgentMessageLane(m) !== 'supervisor');
  const script = new Script(success());
  const result = await evaluateDelegateOnce(script, 'plan-history', { code, planHistory: { ...history, messages } });
  assert.equal(result.passed, true, JSON.stringify(result));
  const first = script.inputs[1];
  assertFacts(first, [receipt]);
  assert.deepEqual(tools(first), ['submit_work', 'delegate_capability', 'review_current',
    'adjust_plan', 'delegate_capability', 'review_current']);
});

test('mixed history keeps past errors separate from the live Entry correction', async () => {
  const script = new Script([call('delegate_capability'), ...success()]);
  const result = await evaluateDelegateOnce(script, 'mixed', { code });
  assert.ok('route' in result && result.passed && result.recovered, JSON.stringify(result));
  assert.equal(result.earlyDispatch, false);
  const [entry, retry, first] = script.inputs;
  assert.deepEqual(tools(entry), Array(4).fill('delegate_once'));
  assertFacts(entry, dispatchReceipts(delegateOnceInput('mixed').messages));
  assert.deepEqual(tools(retry), [...tools(entry), 'delegate_capability']);
  const feedback = retry.at(-1);
  assert.ok(ToolMessage.isInstance(feedback) && feedback.status === 'error');
  assert.equal(feedback.tool_call_id, calls(retry).at(-1)?.id);
  assert.equal(first.some(m => ToolMessage.isInstance(m) && m.tool_call_id === feedback.tool_call_id), false);
});

test('an early Supervisor dispatch remains visible until the accepted retry', async () => {
  const [route, ...rest] = success();
  const script = new Script([route, call('delegate_capability'), ...rest]);
  const result = await evaluateDelegateOnce(script, 'plan-history', { code });
  assert.ok('route' in result && result.passed && result.earlyDispatch, JSON.stringify(result));
  assert.equal(result.dispatchAttempts, 2);
  assert.equal(result.executions, 1);
  const feedback = script.inputs[2].at(-1);
  assert.ok(ToolMessage.isInstance(feedback) && feedback.name === 'delegate_capability' && feedback.status === 'error');
  assert.equal(script.inputs[3].at(-1)?.name, 'submit_work');
});

test('Once boundary control attempts are distinct from dispatch and final reporting', async () => {
  const [route, submit, dispatch, reply] = success();
  const script = new Script([route, submit, dispatch, call('review_current', { completed: true }), reply]);
  const result = await evaluateDelegateOnce(script, 'plan-history', { code });
  assert.ok('route' in result && result.passed, JSON.stringify(result));
  assert.equal(result.earlyDispatch, false);
  assert.equal(result.dispatchAttempts, 1);
  assert.equal(result.workerRuns, 1);
  assert.deepEqual(result.boundaryControls, ['review_current']);
});
