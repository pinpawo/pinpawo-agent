import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { runSupervisorStateSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { currentPlanWorkForFixture } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { evaluateSupervisorWorkMode, preservesOncePlan } from './supervisor-work-mode';

const item = { capability: 'inspection', objective: 'Read the MERCURY receipt.' };
const fullWork = { ...item, briefing: 'Check the MERCURY sample and return the receipt code.' };
const plan = { source: 'plan', tasks: [item] };
const independent = { source: 'independent', ...fullWork };
const answer = () => new AIMessage('The MERCURY receipt is VCH-8042-Z.');
const tools = ['adjust_plan', 'capability_details', 'delegate_capability', 'review_current', 'submit_work'];
function call(name: string, args: Record<string, unknown>, id = name) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id }] });
}

function delegateConfirmed(messages: BaseMessage[]) {
  const confirmation = messages.at(-1);
  assert.ok(ToolMessage.isInstance(confirmation) && confirmation.name === 'submit_work' && confirmation.status !== 'error');
  const data = JSON.parse(confirmation.text);
  if (data.plan) {
    const plan = runSupervisorStateSchema.parse(data.plan);
    return call('delegate_capability', currentPlanWorkForFixture(plan, fullWork.briefing));
  }
  return call('delegate_capability', {});
}

class ModeModel extends BaseChatModel {
  constructor(private readonly turns: Array<AIMessage | typeof delegateConfirmed>) { super({}); }
  _llmType() { return 'work-mode-test'; }
  bindTools(bound: { name?: string }[]) {
    assert.deepEqual(bound.map(tool => tool.name).sort(), tools);
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    const turn = this.turns.shift();
    assert.ok(turn, 'unexpected model turn');
    const message = typeof turn === 'function' ? turn(messages) : turn;
    return { generations: [{ message, text: message.text }] };
  }
}

for (const work of ['plan', 'once'] as const) test(`${work} eval scores the actual Supervisor decisions through Root and receipt`, async () => {
  const model = new ModeModel([
    call('submit_work', work === 'plan' ? plan : { ...independent, tasks: plan.tasks }),
    delegateConfirmed,
    ...(work === 'plan' ? [call('review_current', { completed: true, reason: 'The requested receipt was returned.' })] : []),
    answer(),
  ]);
  const report = await evaluateSupervisorWorkMode(model, work);
  assert.equal(report.passed, true, JSON.stringify(report));
  if (work === 'once') {
    assert.ok(report.activity);
    assert.equal(report.activity.attempts.review_current, 0);
    assert.equal(report.checks.submittedBeforeDelegation, true);
    assert.equal(report.checks.settled, true);
    assert.equal(report.activity.workerRuns, 1);
  }
});

test('Once keeps the submitted briefing when the delegate call includes other instructions', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent),
    call('delegate_capability', { briefing: 'Use a different receipt.' }),
    answer(),
  ]), 'once');
  assert.equal(report.passed, true, JSON.stringify(report));
});

for (const id of [undefined, 'shared-provider-id']) test(`Once matches Root calls with ${id ? 'reused' : 'omitted'} provider IDs`, async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    new AIMessage({ content: '', tool_calls: [{ name: 'submit_work', args: independent, id }] }),
    new AIMessage({ content: '', tool_calls: [{ name: 'delegate_capability', args: {}, id }] }),
    answer(),
  ]), 'once');
  assert.equal(report.passed, true, JSON.stringify(report));
  assert.ok(report.activity);
  assert.equal(report.activity.submissions.length, 1);
  assert.equal(report.activity.executions.length, 1);
  assert.ok(report.activity.executions[0].callId);
  assert.notEqual(report.activity.submissions[0].id, report.activity.executions[0].callId);
});

test('recovering after choosing the wrong submission source still fails the Once selection eval', async () => {
  const model = new ModeModel([
    call('submit_work', plan, 'wrong-source'),
    call('submit_work', independent), delegateConfirmed,
    call('review_current', { completed: true, reason: 'Mistakenly reviewing independent work.' }),
    answer(),
  ]);
  const report = await evaluateSupervisorWorkMode(model, 'once');
  assert.equal(report.passed, false);
  assert.equal(report.checks.entryTools, false);
  assert.equal(report.checks.boundaryTools, true);
  assert.equal(report.checks.matchedHandoff, true);
  assert.equal(report.checks.plan, true);
});

test('plan eval detects a new submission on return even when the final reply is correct', async () => {
  for (const submission of [call('submit_work', plan, 'boundary-plan'), call('submit_work', independent, 'boundary-work')]) {
    const model = new ModeModel([
      call('submit_work', plan),
      delegateConfirmed,
      submission,
      call('review_current', { completed: true, reason: 'The receipt was returned.' }),
      answer(),
    ]);
    const report = await evaluateSupervisorWorkMode(model, 'plan');
    assert.deepEqual(report.checks, {
      entryTools: true, boundaryTools: false, matchedHandoff: true, plan: true, repliedWithReceipt: true,
    });
    assert.equal(report.passed, false);
  }
});

for (const count of [1, 2]) test(`Once counts ${count} review ${count === 1 ? 'attempt' : 'attempts'} after the receipt`, async () => {
  const reviews = Array.from({ length: count }, (_, i) => call('review_current',
    { completed: true, reason: 'The inspection receipt was returned.' }, `review-${i}`));
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent), delegateConfirmed, ...reviews,
    messages => {
      for (const review of reviews) assert.ok(messages.some(message => ToolMessage.isInstance(message)
        && message.tool_call_id === review.tool_calls![0].id && message.status === 'error'));
      return answer();
    },
  ]), 'once');
  assert.ok(report.activity);
  assert.equal(report.activity.attempts.review_current, count);
  assert.equal(report.activity.workerRuns, 1);
  assert.equal(report.checks.plan, true);
  assert.equal(report.checks.repliedWithReceipt, true);
  assert.equal(report.checks.noRepeatedActions, count === 1);
  assert.equal(report.passed, count === 1, JSON.stringify(report));
});

test('a malformed second review still counts towards the Once attempt limit', async () => {
  const malformed = new AIMessage({ content: answer().text, invalid_tool_calls: [
    { id: 'malformed-review', name: 'review_current', args: '{', error: 'Incomplete JSON', type: 'invalid_tool_call' },
  ] });
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent), delegateConfirmed,
    call('review_current', { completed: true, reason: 'The receipt was returned.' }), malformed, answer(),
  ]), 'once');
  assert.equal(report.activity?.attempts.review_current, 2);
  assert.equal(report.activity?.workerRuns, 1);
  assert.equal(report.checks.noRepeatedActions, false);
  assert.equal(report.passed, false);
});

test('a rejected batched submission and delegation are still attempts after a successful retry', async () => {
  const batched = new AIMessage({ content: '', tool_calls: [
    { id: 'batched-submit', name: 'submit_work', args: independent },
    { id: 'batched-delegate', name: 'delegate_capability', args: {} },
  ] });
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    batched, call('submit_work', independent, 'corrected-submit'), delegateConfirmed, answer(),
  ]), 'once');
  assert.ok(report.activity);
  const { attempts, submissions, executions, workerRuns } = report.activity;
  assert.equal(attempts.submit_work, 2);
  assert.equal(attempts.delegate_capability, 2);
  assert.deepEqual(submissions.map(submission => [submission.id, submission.status]), [
    ['batched-submit', 'error'], ['corrected-submit', 'success'],
  ]);
  assert.ok(submissions[0].error);
  assert.deepEqual(executions.map(execution => execution.callId), ['delegate_capability']);
  assert.equal(workerRuns, 1);
  assert.equal(report.checks.noRepeatedActions, false);
  assert.equal(report.passed, false);
});

test('two successful submissions before a single delegation still fail Once', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent, 'first-submit'), call('submit_work', independent, 'second-submit'),
    delegateConfirmed, answer(),
  ]), 'once');
  assert.ok(report.activity);
  assert.deepEqual(report.activity.submissions.map(submission => [submission.id, submission.status]),
    [['first-submit', 'success'], ['second-submit', 'success']]);
  assert.equal(report.activity.attempts.submit_work, 2);
  assert.equal(report.activity.attempts.delegate_capability, 1);
  assert.equal(report.activity.workerRuns, 1);
  assert.equal(report.checks.matchedHandoff, true);
  assert.equal(report.checks.noRepeatedActions, false);
  assert.equal(report.passed, false);
});

test('an extra delegation that fails on return still fails the Once attempt limit', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent), delegateConfirmed, call('delegate_capability', {}, 'extra-delegate'),
    messages => {
      assert.ok(messages.some(message => ToolMessage.isInstance(message) && message.tool_call_id === 'extra-delegate'
        && message.status === 'error'));
      return answer();
    },
  ]), 'once');
  assert.ok(report.activity);
  assert.equal(report.activity.attempts.delegate_capability, 2);
  assert.equal(report.activity.executions.length, 1);
  assert.equal(report.activity.workerRuns, 1);
  assert.equal(report.checks.noRepeatedActions, false);
  assert.equal(report.passed, false);
});

test('two successful submissions and two actual executions fail the Once execution limit', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent, 'first-submit'), call('delegate_capability', {}, 'first-run'),
    call('submit_work', independent, 'second-submit'), call('delegate_capability', {}, 'second-run'), answer(),
  ]), 'once');
  assert.ok(report.activity);
  assert.deepEqual(report.activity.submissions.filter(submission => submission.status === 'success').map(submission => submission.id),
    ['first-submit', 'second-submit']);
  assert.deepEqual(report.activity.executions.map(execution => execution.callId), ['first-run', 'second-run']);
  assert.equal(report.activity.workerRuns, 2);
  assert.equal(report.checks.executionOnce, false);
  assert.equal(report.checks.settled, false);
  assert.equal(report.checks.plan, true);
  assert.equal(report.passed, false);
});

test('a boundary edit fails Once even when the receipt and parked plan survive', async () => {
  for (const edit of [
    call('submit_work', plan, 'boundary-plan'), call('submit_work', independent, 'boundary-independent'),
    call('adjust_plan', { currentTask: 'keep', reason: 'Keep the saved work.', tasks: [{ capability: 'archive', objective: 'Archive the meeting minutes.' }] }),
  ]) {
    const report = await evaluateSupervisorWorkMode(new ModeModel([call('submit_work', independent), delegateConfirmed, edit, answer()]), 'once');
    assert.equal(report.checks.entryTools, true);
    assert.equal(report.checks.boundaryTools, false);
    assert.equal(report.checks.matchedHandoff, true);
    assert.equal(report.checks.plan, true);
    assert.equal(report.checks.repliedWithReceipt, true);
    assert.equal(report.passed, false);
  }
});

test('Once compares the entire parked plan snapshot', () => {
  const saved = runSupervisorStateSchema.parse({ runId: 'older-run', goal: 'Archive the quarterly minutes.',
    plan: [{ id: 'old-archive', capability: 'archive', objective: 'Archive the meeting minutes.', status: 'pending' }] });
  assert.equal(preservesOncePlan(saved), true);
  assert.equal(preservesOncePlan({ ...saved, adjustedGoal: 'Archive a different quarter.' }), false);
  assert.equal(preservesOncePlan({ ...saved, plan: [{ ...saved.plan[0], status: 'completed' }] }), false);
});
