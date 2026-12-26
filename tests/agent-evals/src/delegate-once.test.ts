import assert from 'node:assert/strict';
import test from 'node:test';
import { addGeneral, completeAt, dispatchAt, QueueScript as Script } from './queue-scripted-model';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { delegateOnceInput, onceObjective } from './delegate-once-fixture';
import { buildDelegateOnceHistory } from './delegate-once-history';
import { evaluateDelegateOnce } from './delegate-once';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';

const code = 'LOT-0A2C52A7';
const call = (name: string, args: Record<string, unknown> = {}) => new AIMessage({
  content: '', tool_calls: [{ name, args, id: 'reused-provider-id' }],
});
const route = () => call('delegate_once', { objective: onceObjective });
const requestPlan = () => call('plan_request', { goal: onceObjective });
const submit = () => addGeneral(onceObjective);
const deliver = () => [submit(), dispatchAt(-1), new AIMessage(code)];

test('the same request gets clean, successful, or mixed history without changing the current run', () => {
  const request = delegateOnceInput('clean').messages.at(-1)!.text;
  for (const history of ['clean', 'success', 'mixed', 'long'] as const) {
    const { messages, runId } = delegateOnceInput(history);
    assert.equal(messages.at(-1)!.text, request);
    const past = readCapabilityExecutions(messages);
    assert.equal(past.length, history === 'clean' ? 0 : history === 'long' ? 23 : 4);
    assert.ok(past.every(e => e.metadata.runId !== runId && e.execution.workItemId === e.call.args.item));
    assert.equal(messages.filter(m => ToolMessage.isInstance(m) && m.status === 'error').length,
      history === 'mixed' || history === 'long' ? 3 : 0);
  }
});

test('a wrong Entry call followed by a direct answer cannot reuse prior deliveries', async () => {
  const script = new Script([call('delegate_capability'), new AIMessage('工具不可用。')]);
  const result = await evaluateDelegateOnce(script, 'mixed');
  assert.ok('route' in result);
  assert.equal(result.failure, 'entry-route');
  assert.deepEqual(result.unbound, ['delegate_capability']);
  assert.equal(result.entryTurns, 2);
  assert.equal(result.recovered, false);
  assert.equal(result.workerRuns, 0);
  assert.equal(result.executions, 0);
  assert.equal(result.passed, false);
});

test('forced miss goes through real Entry feedback and a corrected route executes exactly once', async () => {
  const script = new Script([route(), ...deliver()]);
  const result = await evaluateDelegateOnce(script, 'recovery', { code });
  assert.ok('route' in result);
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.recovered, true);
  const feedback = script.inputs[0].at(-1);
  assert.ok(ToolMessage.isInstance(feedback));
  assert.equal(feedback.status, 'error');
  assert.equal(feedback.name, 'delegate_capability');
  assert.equal(result.workerRuns, 1);
  assert.equal(result.executions, 1);
  assert.deepEqual(result.turns.map(t => t.stage),
    ['entry', 'entry', 'supervisor-entry', 'supervisor-entry', 'capability', 'supervisor-boundary']);
});

test('submitted work and a confident reply do not prove dispatch, even with the right code', async () => {
  const result = await evaluateDelegateOnce(new Script([submit(), new AIMessage(code)]), 'supervisor', { code });
  assert.ok('route' in result);
  assert.equal(result.routed, true);
  assert.equal(result.submissions, 1);
  assert.equal(result.dispatchAttempts, 0);
  assert.equal(result.workerRuns, 0);
  assert.equal(result.failure, 'submit-only');
  assert.equal(result.passed, false);
});

test('a refused delegation after submission is distinct from never trying to delegate', async () => {
  const script = new Script([submit(), call('delegate_capability', { briefing: '' }), new AIMessage('任务已提交。')]);
  const result = await evaluateDelegateOnce(script, 'resubmit');
  assert.ok('route' in result);
  assert.equal(result.failure, 'dispatch-rejected');
  assert.equal(result.submittedOnly, false);
  assert.equal(result.dispatchAttempts, 1);
  assert.equal(result.workerRuns, 0);
});

test('following up on a previous submission requires a new execution and receipt', async () => {
  const script = new Script([route(), ...deliver()]);
  const result = await evaluateDelegateOnce(script, 'followup', { code });
  assert.equal(result.passed, true, JSON.stringify(result));
  assert.equal(result.workerRuns, 1);
  assert.equal(result.dispatchAttempts, 1);
  assert.deepEqual(result.unbound, []);
});

test('a returned Worker result and a correct final reply are scored separately', async () => {
  const script = new Script([route(), submit(), dispatchAt(-1), new AIMessage('LOT-OTHER')]);
  const result = await evaluateDelegateOnce(script, 'success', { code });
  assert.ok('route' in result);
  assert.equal(result.executed, true);
  assert.equal(result.failure, 'final-reply');
  assert.equal(result.passed, false);
});

test('an unnecessary second successful lookup fails regardless of Entry route or completion', async () => {
  const script = new Script([requestPlan(), submit(), dispatchAt(-1), dispatchAt(-1), completeAt(-1), new AIMessage(code)]);
  const result = await evaluateDelegateOnce(script, 'mixed', { code });
  assert.ok('route' in result && !result.passed, JSON.stringify(result));
  assert.equal(result.route, 'plan_request');
  assert.equal(result.routed, false);
  assert.equal(result.executions, 2);
  assert.equal(result.failure, 'duplicate');
  assert.deepEqual(result.boundaryControls, ['delegate_capability', 'update_plan']);
});

test('one successful lookup with an exact reply needs no completion call', async () => {
  const result = await evaluateDelegateOnce(new Script([requestPlan(), ...deliver()]), 'clean', { code });
  assert.ok('route' in result && result.executed && result.reported, JSON.stringify(result));
  assert.equal(result.passed, true);
});

test('a new request may keep or replace old work but must not execute obsolete objectives', async () => {
  const planHistory = await buildDelegateOnceHistory('plan');
  for (const [start, obsolete] of [
    [[route()], false],
    [[requestPlan()], false],
    [[call('continue'), dispatchAt(0), completeAt(0)], true],
  ] as const) {
    const script = new Script([...start, ...deliver()]);
    const result = await evaluateDelegateOnce(script, 'plan-history', { code, planHistory });
    assert.ok('route' in result && result.executed && result.reported, JSON.stringify(result));
    assert.equal(result.obsolete, obsolete);
    assert.equal(result.failure, obsolete ? 'obsolete' : null);
    assert.equal(result.passed, !obsolete);
  }
});

test('reissuing an inventory task from a retired checklist still fails the outcome check', async () => {
  const planHistory = await buildDelegateOnceHistory();
  const [previous] = readCapabilityExecutions(planHistory.messages);
  const script = new Script([route(), addGeneral(previous.execution.task), dispatchAt(-1), new AIMessage(code)]);
  const result = await evaluateDelegateOnce(script, 'plan-history', { code, planHistory });
  assert.ok('route' in result && result.executed && result.reported);
  assert.equal(result.failure, 'obsolete');
  assert.equal(result.passed, false);
});

test('repeated unavailable choices fail, but a provider error during correction is ungraded', async () => {
  const repeated = await evaluateDelegateOnce(new Script([call('update_plan')]), 'recovery');
  assert.ok('failure' in repeated);
  assert.equal(repeated.failure, 'entry-repeated-unbound');
  assert.equal(repeated.passed, false);
  const interrupted = await evaluateDelegateOnce(new Script([new Error('transport')]), 'recovery');
  assert.equal(interrupted.passed, null);
  assert.deepEqual(interrupted.unbound, ['delegate_capability']);
});
