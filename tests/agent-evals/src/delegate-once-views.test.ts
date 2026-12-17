import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  AGENT_MESSAGE_SELECTION_EVENT, getAgentMessageLane, getAgentMessageRunId,
  isEntryRoutingMessage, makeToolProtocolSafe, setAgentMessageDelegationScope,
} from '../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../packages/pet-agent/src/agent/orchestrator/delegation';
import { readCapabilityExecutionPairs, readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import type { MessageViewDiagnostics } from '../../../packages/pet-agent/src/agent/orchestrator/messageViews';
import { xmlTextBlock } from '../../../packages/pet-agent/src/prompts/xml';
import { delegateOnceInput, onceObjective } from './delegate-once-fixture';
import { buildDelegateOnceHistory } from './delegate-once-history';
import { evaluateDelegateOnce } from './delegate-once';
import { groups } from './delegate-once-views';
import { buildFailedRouteHistory } from './message-isolation-history';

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
    assert.ok(AIMessage.isInstance(fact));
    assert.equal(fact.text, xmlTextBlock('previous_execution', receipt.text, ` role="data" status="${receipt.status}"`));
    assert.deepEqual(fact.tool_calls, []);
    assert.equal(fact.additional_kwargs.tool_calls, undefined);
  }
}

function observeInputs() {
  const selections: Array<MessageViewDiagnostics & { location: string }> = [];
  const inputs: BaseMessage[][] = [];
  const callback = BaseCallbackHandler.fromMethods({
    handleCustomEvent(name, data) {
      if (name === AGENT_MESSAGE_SELECTION_EVENT) selections.push(data);
    },
    handleChatModelStart(_model, batches) { inputs.push(...batches); },
  });
  return { inputs, selections, callback };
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

test('selection events match the history delivered to each model in a single delegation', async () => {
  const planHistory = await buildDelegateOnceHistory();
  const { messages: failed } = await buildFailedRouteHistory('continue');
  const failedIds = failed.map(m => m.id);
  const [request, attempt, error, reply] = failed;
  assert.ok(ToolMessage.isInstance(error) && error.status === 'error');
  planHistory.messages.push(...failed);
  const privateId = 'private-worker';
  planHistory.messages.push(setAgentMessageDelegationScope(new AIMessage({ id: privateId, content: 'Private evidence.' }),
    { lane: 'capability:general', runId: 'inventory-once', delegationId: 'prior' }));
  const priorIds = new Set(planHistory.messages.map(m => m.id));
  const projections = readCapabilityExecutionPairs(planHistory.messages).map(({ callMessage, resultMessage }) => ({
    kind: 'previous_execution', callMessageId: callMessage.id, resultMessageId: resultMessage.id,
  }));
  const { inputs, selections, callback } = observeInputs();
  const result = await evaluateDelegateOnce(new Script(success()), 'plan-history', { code, planHistory, callbacks: [callback] });
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.workerRuns, 1);
  assert.equal(inputs.length, 5);
  assert.ok(inputs.flat().every(message => message.id !== privateId));
  // The second Supervisor model call reads the live submit_work result within the same invocation.
  const [entry, first, , worker, boundary] = inputs;
  assert.deepEqual(tools(worker), []);
  assertFacts(worker, dispatchReceipts(planHistory.messages));
  assert.deepEqual(selections.map(event => event.location), [
    'entry_answer.history', 'supervisor.entry', 'capability.input_messages', 'supervisor.boundary',
  ]);
  assert.deepEqual(selections.map(event => event.projected), [projections, [], projections, projections]);
  for (const [index, messages] of [entry, first, worker, boundary].entries()) {
    const event = selections[index];
    const history = messages.filter(m => priorIds.has(m.id) || (getAgentMessageRunId(m) && !isDelegationBriefingMessage(m)));
    assert.deepEqual(event.selectedMessageIds, history.map(m => m.id), event.location);
    const excluded = new Map(event.excluded.map(item => [item.messageId, item.reason]));
    assert.equal(excluded.get(privateId), 'delegation_not_selected', event.location);
    assert.equal(event.canonicalMessageCount, history.length + excluded.size, event.location);
    for (const { callMessageId } of event.projected) {
      assert.equal(excluded.get(callMessageId), 'execution_projected', event.location);
    }
    const isEntry = event.location === 'entry_answer.history';
    const visible = event.selectedMessageIds.filter(id => failedIds.includes(id));
    assert.deepEqual(visible, isEntry ? failedIds : [request.id, reply.id], event.location);
    if (!isEntry) {
      assert.equal(excluded.get(attempt.id!), 'entry_routing_not_selected', event.location);
      assert.equal(excluded.get(error.id!), 'entry_routing_not_selected', event.location);
    }
  }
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
  const { inputs, callback } = observeInputs();
  const result = await evaluateDelegateOnce(script, 'long', { code, callbacks: [callback] });
  assert.equal(result.passed, true, JSON.stringify(result));
  const [entry, first, , settled] = script.inputs;
  const worker = inputs.find(messages => messages.some(isDelegationBriefingMessage));
  assert.ok(worker);
  assert.deepEqual(tools(worker), []);
  assertFacts(worker, deliveries);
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
