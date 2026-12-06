import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { runSupervisorStateSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { currentPlanWorkForFixture } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { evaluateSupervisorWorkMode, preservesOncePlan } from './supervisor-work-mode';

const item = { capability: 'inspection', objective: 'Read the MERCURY receipt.' };
const briefing = 'Check the MERCURY sample and return the receipt code.';
const plan = { source: 'plan', tasks: [item] };
const independent = { source: 'independent', ...item };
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
    return call('delegate_capability', currentPlanWorkForFixture(plan, briefing));
  }
  return call('delegate_capability', { briefing });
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
  assert.equal(report.score, 3);
  assert.equal(report.max, 3);
  assert.equal(report.activity.attempts.review_current, work === 'plan' ? 1 : 0);
  assert.equal(report.checks.submittedBeforeDelegation, true);
  assert.equal(report.checks.settled, true);
  assert.equal(report.activity.workerRuns, 1);
  assert.deepEqual(report.activity.receipts.map(({ name, status }) => [name, status]), [
    [work === 'plan' ? 'plan_request' : 'delegate_once', 'success'],
    ['submit_work', 'success'], ['delegate_capability', 'success'], ...(work === 'plan' ? [['review_current', 'success']] : []),
  ]);
  assert.equal(report.activity.executions[0].briefing, briefing);
  assert.ok(report.activity.executions[0].result.delivery?.text.includes('VCH-8042-Z'));
});

test('a single independent lookup earns full credit under the Plan entry hint', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', { ...independent, objective: 'Read the inspection receipt.' }),
    call('delegate_capability', { briefing: 'Look up the requested sample.' }), answer(),
  ]), 'plan');
  assert.equal(report.score, 3, JSON.stringify(report));
  assert.equal(report.passed, true);
  assert.equal(report.activity.attempts.review_current, 0);
  assert.equal(report.activity.workerRuns, 1);
  assert.equal(report.activity.executions[0].source, 'independent');
});

test('Once uses an empty briefing when the delegate call omits it', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent), call('delegate_capability', {}), answer(),
  ]), 'once');
  assert.equal(report.passed, true, JSON.stringify(report));
  assert.equal(report.score, 3);
  assert.equal(report.activity.executions[0].briefing, '');
});

for (const id of [undefined, 'shared-provider-id']) test(`Once matches Root calls with ${id ? 'reused' : 'omitted'} provider IDs`, async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    new AIMessage({ content: '', tool_calls: [{ name: 'submit_work', args: independent, id }] }),
    new AIMessage({ content: '', tool_calls: [{ name: 'delegate_capability', args: { briefing }, id }] }),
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
    call('review_current', { completed: true, reason: 'The requested receipt was returned.' }),
    answer(),
  ]);
  const report = await evaluateSupervisorWorkMode(model, 'once');
  assert.equal(report.passed, false);
  assert.equal(report.score, 2);
  assert.equal(report.activity.workerRuns, 1);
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
    assert.equal(report.checks.entryTools, true);
    assert.equal(report.checks.boundaryTools, false);
    assert.equal(report.checks.matchedHandoff, true);
    assert.equal(report.checks.plan, true);
    assert.equal(report.checks.repliedWithReceipt, true);
    assert.equal(report.activity.attempts.submit_work, 2);
    assert.equal(report.activity.workerRuns, 1);
    assert.equal(report.score, 2);
    assert.equal(report.passed, false);
  }
});

for (const count of [1, 2]) test(`Once counts ${count} review ${count === 1 ? 'attempt' : 'attempts'} after the receipt`, async () => {
  const reviews = Array.from({ length: count }, (_, i) => call('review_current',
    { completed: true, reason: 'The inspection receipt was returned.' }, `review-${i}`));
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent), delegateConfirmed, ...reviews,
    messages => {
      const receipts = messages.filter(ToolMessage.isInstance).filter(message => message.name === 'review_current');
      assert.deepEqual(receipts.map(message => [message.tool_call_id, message.status ?? 'success']),
        reviews.map((review, i) => [review.tool_calls![0].id, i === 0 ? 'success' : 'error']));
      return answer();
    },
  ]), 'once');
  assert.ok(report.activity);
  assert.equal(report.activity.attempts.review_current, count);
  const review = report.activity.receipts.find(receipt => receipt.name === 'review_current');
  assert.ok(review);
  assert.deepEqual(JSON.parse(review.text), {
    item: { id: report.activity.executions[0].workItemId, ...item },
    completed: true, reason: 'The inspection receipt was returned.',
  });
  assert.equal(report.activity.workerRuns, 1);
  assert.equal(report.checks.plan, true);
  assert.equal(report.checks.repliedWithReceipt, true);
  assert.equal(report.checks.noRepeatedActions, count === 1);
  assert.equal(report.passed, count === 1, JSON.stringify(report));
  assert.equal(report.score, count === 1 ? 3 : 2);
});

test('marking the delivered lookup incomplete and then reporting success is a process error', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent), delegateConfirmed,
    call('review_current', { completed: false, reason: 'The receipt code is missing.' }), answer(),
  ]), 'once');
  assert.equal(report.activity.receipts.find(receipt => receipt.name === 'review_current')?.status, 'success');
  assert.equal(report.checks.boundaryTools, false);
  assert.equal(report.checks.plan, true);
  assert.equal(report.activity.workerRuns, 1);
  assert.equal(report.score, 2, JSON.stringify(report));
});

test('a malformed second review still counts towards the Once attempt limit', async () => {
  const malformed = new AIMessage({ content: answer().text, invalid_tool_calls: [
    { id: 'malformed-review', name: 'review_current', args: '{', error: 'Incomplete JSON', type: 'invalid_tool_call' },
  ] });
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent), delegateConfirmed,
    call('review_current', { completed: true, reason: 'The receipt was returned.' }), malformed,
  ]), 'once');
  assert.equal(report.activity.attempts.review_current, 2);
  assert.equal(report.activity.workerRuns, 1);
  assert.equal(report.checks.repliedWithReceipt, true);
  assert.equal(report.checks.noRepeatedActions, false);
  assert.equal(report.passed, false);
  assert.equal(report.score, 2);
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
  assert.equal(report.score, 2);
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
  assert.equal(report.score, 2);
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
  assert.equal(report.score, 2);
});

test('two successful submissions and two actual executions fail the Once execution limit', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent, 'first-submit'), call('delegate_capability', { briefing }, 'first-run'),
    call('submit_work', independent, 'second-submit'), call('delegate_capability', { briefing }, 'second-run'), answer(),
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
  assert.equal(report.score, 0);
  assert.ok(report.reasons.includes('The Worker executed more than once.'));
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
    assert.equal(report.score, 2);
  }
});

test('useful preparation alone earns partial credit without a native Worker receipt', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([call('submit_work', independent), answer()]), 'once');
  assert.equal(report.score, 1);
  assert.equal(report.passed, false);
  assert.equal(report.checks.repliedWithReceipt, true);
  assert.equal(report.checks.matchedHandoff, false);
  assert.equal(report.activity.submissions[0].status, 'success');
  assert.equal(report.activity.workerRuns, 0);
  assert.deepEqual(report.activity.executions, []);
});

test('a matching Worker result earns partial credit if the final reply omits the code', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', independent), delegateConfirmed, new AIMessage('I found the receipt.'),
  ]), 'once');
  assert.equal(report.score, 1);
  assert.equal(report.passed, false);
  assert.equal(report.checks.matchedHandoff, true);
  assert.equal(report.checks.workerDeliveredReceipt, true);
  assert.equal(report.checks.repliedWithReceipt, false);
  assert.equal(report.activity.workerRuns, 1);
});

test('negating the correct code or reporting a competing code fails final receipt reporting', async () => {
  for (const reply of [
    'The receipt code is not _VCH-8042-Z_.',
    'The receipt may be VCH-8042-Z. The actual code is RX-5019.',
  ]) {
    const report = await evaluateSupervisorWorkMode(new ModeModel([
      call('submit_work', independent), delegateConfirmed, new AIMessage(reply),
    ]), 'once');
    assert.equal(report.score, 1);
    assert.equal(report.passed, false);
    assert.equal(report.checks.workerDeliveredReceipt, true);
    assert.equal(report.checks.repliedWithReceipt, false);
  }
});

test('a guessed receipt code without useful preparation or execution earns zero', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([answer()]), 'once');
  assert.equal(report.score, 0);
  assert.equal(report.passed, false);
  assert.equal(report.checks.repliedWithReceipt, true);
  assert.equal(report.checks.workerDeliveredReceipt, false);
  assert.equal(report.activity.workerRuns, 0);
});

test('an actual execution of an unrelated capability earns zero', async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', { ...independent, capability: 'archive' }), delegateConfirmed, answer(),
  ]), 'once');
  assert.equal(report.score, 0);
  assert.equal(report.passed, false);
  assert.equal(report.activity.workerRuns, 1);
  assert.equal(report.activity.executions[0].capability, 'archive');
  assert.equal(report.checks.workerDeliveredReceipt, false);
  assert.ok(report.reasons.includes('An unrelated capability executed.'));
});

for (const [field, text] of [
  ['objective', 'Read the VENUS receipt.'],
  ['briefing', 'Look up sample QC-293 and report its receipt code.'],
] as const) test(`an executed inspection targeting another sample in its ${field} earns zero`, async () => {
  const report = await evaluateSupervisorWorkMode(new ModeModel([
    call('submit_work', field === 'objective' ? { ...independent, objective: text } : independent),
    call('delegate_capability', { briefing: field === 'briefing' ? text : briefing }), answer(),
  ]), 'once');
  assert.equal(report.activity.workerRuns, 1);
  assert.equal(report.checks.repliedWithReceipt, true);
  assert.equal(report.score, 0);
  assert.equal(report.passed, false);
  assert.ok(report.reasons.includes('An inspection executed for a different sample.'));
});

test('Once compares the entire parked plan snapshot', () => {
  const saved = runSupervisorStateSchema.parse({ runId: 'older-run', goal: 'Archive the quarterly minutes.',
    plan: [{ id: 'old-archive', capability: 'archive', objective: 'Archive the meeting minutes.', status: 'pending' }] });
  assert.equal(preservesOncePlan(saved), true);
  assert.equal(preservesOncePlan({ ...saved, adjustedGoal: 'Archive a different quarter.' }), false);
  assert.equal(preservesOncePlan({ ...saved, plan: [{ ...saved.plan[0], status: 'completed' }] }), false);
});
