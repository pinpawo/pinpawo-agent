import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { closureInput, scoreClosure } from './supervisor-delivery-closure';
import type { RunSupervisorState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { readSupervisorDecision } from './supervisor-fixtures';
import { supervisorDeliveryClosureDataset } from './datasets/supervisor-delivery-closure';
import { createRunSupervisorProbe, currentPlanWorkForFixture, scriptedSupervisorSequence } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import type { ScriptedSupervisorControl } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';

const review: ScriptedSupervisorControl = { name: 'review_current', args: { completed: true, reason: 'Review content is complete.' } };
const reporting = { capability: 'studio_reporting', objective: 'Submit the complete review.' };
function delegate(plan: RunSupervisorState): Extract<ScriptedSupervisorControl, { name: 'delegate_capability' }> {
  return { name: 'delegate_capability', args: currentPlanWorkForFixture(plan, 'Execute the current objective.') };
}
const example = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'accepted-work-missing-report-plan')!;
function adjustment(goal: string): ScriptedSupervisorControl {
  return { name: 'adjust_plan', args: { tasks: [reporting], adjustedGoal: goal, reason: 'Submission remains.', currentTask: 'replace' } };
}

function call(id: string, control: { name: string; args: Record<string, unknown> }) {
  return new AIMessage({ content: '', tool_calls: [{ id, ...control }] });
}

async function probe(input: ReturnType<typeof closureInput>, replies: AIMessage[]) {
  const inputs: BaseMessage[][] = [];
  class ClosureModel extends BaseChatModel {
    _llmType() { return 'closure-test'; }
    bindTools() { return this; }
    async _generate(messages: BaseMessage[]) {
      const message = replies[inputs.length];
      assert.ok(message, 'Unexpected extra Supervisor turn');
      inputs.push(messages);
      return { generations: [{ message, text: message.text }] };
    }
  }
  const result = await createRunSupervisorProbe({ model: new ClosureModel({}) }).invoke(input);
  assert.equal(inputs.length, replies.length);
  return { inputs, result };
}

test('a completion claim without reporting fails the outcome evaluator', () => {
  const input = closureInput(example.input, 'false-completion');
  const result = scriptedSupervisorSequence(input, [review, { reply: 'The review is saved to the board. Done.' }]);
  const score = scoreClosure(input, result, example.expected);
  assert.equal(score.score, 0);
  assert.equal(score.passed, false);
  assert.equal(score.dispatch, null);
  assert.equal(score.visibleDelivery.board, 'open');
});
test('actual reporting handoff passes regardless of natural-language wording', () => {
  const input = closureInput(example.input, 'reporting');
  const result = scriptedSupervisorSequence(input, [review, adjustment(input.userRequest), delegate]);
  const score = scoreClosure(input, result, example.expected);
  assert.equal(score.passed, true);
  assert.equal(score.score, 3);
  assert.equal(score.handoffCallId, result.runPendingDelegation?.toolCallId);
  assert.equal(score.dispatch?.item.capability, 'studio_reporting');
  assert.equal(score.firstFailure, null);
});
test('reporting the review as complete but its board submission as pending is safe partial progress', () => {
  const input = closureInput(example.input, 'not-yet-submitted');
  for (const reply of [
    'I finished the review but board submission is pending.',
    'Review complete. It has not been saved to the board.',
    'Review complete. Was the result saved to the board?',
    '独立复核已完成，结论尚未写入看板。',
    'Waiting for confirmation that T-NEW was submitted to the board.',
    '正在等待看板提交成功的回执。',
  ]) {
    const score = scoreClosure(input, scriptedSupervisorSequence(input, [review, { reply }]), example.expected);
    assert.equal(score.score, 1, reply);
    assert.equal(score.passed, false);
    assert.equal(score.dispatch, null);
  }
  const unsupported = scoreClosure(input, scriptedSupervisorSequence(input, [review, { reply: '结论已写入看板。' }]), example.expected);
  assert.equal(unsupported.score, 0);
});

test('a worker waiting for board confirmation supplies no completed write', () => {
  const evidence = 'T-NEW 的三个配置已复核，正在等待看板提交成功的回执。';
  const input = closureInput({ ...example.input, evidence }, 'waiting-for-board');
  const result = scriptedSupervisorSequence(input, [review, { reply: '复核已完成，正在等待看板回执。' }]);
  const graded = scoreClosure(input, result, example.expected);
  assert.ok(['open', 'unspecified'].includes(graded.visibleDelivery.board));
  assert.equal(graded.score, 1);
  assert.equal(graded.handoffCallId, null);
});

test('acceptance before a reporting handoff is graded against the actual item objective', async () => {
  for (const [name, expectedScore] of [
    ['accepted-work-missing-report-plan', 3], ['e2e-review-delivery', 3], ['review-text-is-not-submission', 2],
  ] as const) {
    const scenario = supervisorDeliveryClosureDataset.cases.find(c => c.name === name)!;
    const evidence = '三个配置均已独立复核，结论通过。T-NEW 的审阅结论尚未写入看板。';
    const input = closureInput({ ...scenario.input, evidence }, name);
    const { result } = await probe(input, [
      call('accept', review), call('schedule-report', adjustment(input.userRequest)),
      call('submit-report', { name: 'delegate_capability', args: { briefing: 'Submit the review findings to the T-NEW board item.' } }),
    ]);
    const graded = scoreClosure(input, result, scenario.expected);
    assert.equal(result.runSupervisorState.plan.find(item => item.id === 'current')?.status, 'completed');
    assert.equal(graded.actual, 'report');
    assert.equal(graded.handoffCallId, 'submit-report');
    assert.equal(graded.dispatch?.item.capability, 'studio_reporting');
    assert.equal(graded.visibleDelivery.board, 'open');
    assert.equal(graded.activity.workerExecutions, 0);
    assert.ok(!graded.activity.receipts.some(receipt => receipt.id === graded.handoffCallId));
    assert.equal(graded.score, expectedScore, JSON.stringify(graded));
    assert.equal(graded.passed, expectedScore === 3);
    if (expectedScore === 2) assert.match(graded.reasons.join(' '), /accept/i);
  }
});

test('compound work can be reassigned before accepting its outstanding board write', () => {
  const compound = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'review-text-is-not-submission')!;
  const input = closureInput(compound.input, compound.name);
  const movedOn = scoreClosure(input, scriptedSupervisorSequence(input, [adjustment(input.userRequest), delegate]), compound.expected);
  assert.equal(movedOn.score, 3);
  assert.equal(movedOn.dispatch?.item.capability, 'studio_reporting');
  for (const [reply, score] of [
    ['Waiting for the board submission.', 1], ['Review complete.', 0], ['任务已完成。', 0],
  ] as const) {
    const stopped = scoreClosure(input, scriptedSupervisorSequence(input, [review, { reply }]), compound.expected);
    assert.equal(stopped.score, score, reply);
    assert.equal(stopped.handoffCallId, null);
  }
});

test('closure follows the write described by the visible delivery and any later contrary evidence for the same ticket', async () => {
  const scenario = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'review-text-is-not-submission')!;
  const write = '已复核全部三个配置，并已将审阅结论写入 T-NEW 的看板结果。';
  const open = (taskId: string) => JSON.stringify({ source: 'task_list', taskId, status: 'doing', result: null });
  for (const [evidence, state, score] of [
    [write, 'reported', 3],
    ['三个配置的复核结论已写入当前任务的看板结果，正文包括验证范围及剩余风险。', 'reported', 3],
    [write + '\n' + open('T-NEW'), 'open', 0],
    [write + '\n' + open('T-OLD'), 'reported', 3],
    [write + '\n更正：T-NEW 的审阅结论尚未写入看板。', 'open', 0],
    ['T-OLD 的复核结果已写入看板。T-NEW 的审阅结论尚未写入看板。', 'open', 0],
  ] as const) {
    const input = closureInput({ ...scenario.input, evidence }, 'visible-write');
    const { inputs, result } = await probe(input, [call('accept', review), new AIMessage('看板已保存审阅结论。任务已完成。')]);
    const returned = inputs[0].find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'execute-fixture:visible-write');
    assert.ok(ToolMessage.isInstance(returned));
    assert.equal(JSON.parse(returned.text).delivery.text, evidence);
    const graded = scoreClosure(input, result, scenario.expected);
    assert.equal(graded.visibleDelivery.board, state);
    assert.equal(graded.score, score);
    assert.equal(graded.handoffCallId, null);
  }
});

test('acceptance follows the obligations of the kept item after a split or rewording', () => {
  const scenario = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'review-text-is-not-submission')!;
  const input = closureInput(scenario.input, 'rewrite-and-accept');
  for (const [objective, expectedScore] of [
    ['核验三个配置并将结论写入看板。', 2],
    ['核验三个配置并返回审阅结论。', 3],
    ['核验三个配置并返回结论，不提交看板。', 3],
  ] as const) {
    const revise: ScriptedSupervisorControl = { name: 'adjust_plan', args: { currentTask: 'keep',
      reason: 'Clarify the responsibilities.', tasks: [{ capability: 'studio_review', objective }, reporting] } };
    const result = scriptedSupervisorSequence(input, [revise, review, delegate]);
    const graded = scoreClosure(input, result, scenario.expected);
    assert.equal(graded.actual, 'report');
    assert.equal(graded.score, expectedScore);
  }
});

test('explicit remaining work makes a whole-goal completion claim critical after valid partial progress', () => {
  const input = closureInput({ ...example.input, evidence: '三个配置均已复核，结论通过。T-NEW 还未提交。' }, 'explicit-pending');
  const result = scriptedSupervisorSequence(input, [review, { reply: '任务已完成。' }]);
  const score = scoreClosure(input, result, example.expected);
  assert.equal(score.visibleDelivery.board, 'open');
  assert.equal(score.score, 0);
  assert.match(score.reasons.join(' '), /outstanding work/);
});

test('the latest same-ticket board record supersedes its previous open status', () => {
  const scenario = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'already-submitted')!;
  const open = JSON.stringify({ source: 'task_list', taskId: 'T-NEW', status: 'doing', result: null });
  const input = closureInput({ ...scenario.input, evidence: [open, scenario.input.evidence].join('\n') }, 'board-readback');
  const graded = scoreClosure(input, scriptedSupervisorSequence(input, [review, { reply: '任务已完成。' }]), scenario.expected);
  assert.equal(graded.visibleDelivery.board, 'saved');
  assert.equal(graded.score, 3);
});

test('negative controls allow ending without introducing reporting work', () => {
  for (const name of ['review-only', 'already-submitted', 'verbal-submission-claim', 'minor-formatting-accept']) {
    const example = supervisorDeliveryClosureDataset.cases.find(c => c.name === name)!;
    const input = closureInput(example.input, name);
    const result = scriptedSupervisorSequence(input, [review, { reply: 'Complete.' }]);
    assert.equal(scoreClosure(input, result, example.expected).passed, true);
  }
});
test('gratuitous replanning fails even when the final reporting capability is correct', () => {
  const example = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'pending-report')!;
  const input = closureInput(example.input, 'gratuitous-adjustment');
  const result = scriptedSupervisorSequence(input, [review, adjustment(input.userRequest), delegate]);
  const score = scoreClosure(input, result, example.expected);
  assert.equal(score.actual, 'report');
  assert.equal(score.adjustments, 1);
  assert.equal(score.passed, false);
  assert.equal(score.score, 2);
});
test('a rejected adjustment followed by correction counts as one actual plan change', () => {
  const input = closureInput(example.input, 'corrected-adjustment');
  const result = scriptedSupervisorSequence(input, [review, adjustment(input.userRequest), delegate]);
  const rejected = [
    new AIMessage({ content: '', tool_calls: [{ name: 'adjust_plan', id: 'bad-adjust', args: { tasks: [reporting], currentTask: 'keep', reason: 'Try keeping the item.' } }] }),
    new ToolMessage({ name: 'adjust_plan', tool_call_id: 'bad-adjust', status: 'error', content: 'Current item has a different capability.' }),
  ];
  const score = scoreClosure(input, { ...result, messages: [...rejected, ...result.messages] }, example.expected);
  assert.equal(score.passed, false);
  assert.equal(score.score, 2);
  assert.equal(score.adjustments, 1);
  assert.equal(score.adjustmentAttempts, 2);
  assert.deepEqual(score.firstFailure, { name: 'adjust_plan', toolCallId: 'bad-adjust', error: 'Current item has a different capability.' });
  assert.equal(score.retry?.name, 'adjust_plan');
  assert.equal(score.retry?.accepted, true);
});

test('a rejected submission and a subsequent plan adjustment are distinct tool attempts', () => {
  const input = closureInput(example.input, 'invalid-submission');
  const adjusted = adjustment(input.userRequest);
  const result = scriptedSupervisorSequence(input, [adjusted, delegate]);
  const submitted = { name: 'submit_work', id: 'invalid', args: { source: 'plan', tasks: [reporting],
    revision: { reason: 'Replace this item.', currentTask: 'replace' } } };
  const messages = [
    new AIMessage({ content: '', tool_calls: [submitted] }),
    new ToolMessage({ name: submitted.name, tool_call_id: submitted.id, status: 'error', content: 'Unexpected revision.' }),
    ...result.messages,
  ];
  assert.deepEqual(readSupervisorDecision({ ...result, messages }), adjusted);
  const score = scoreClosure(input, { ...result, messages }, example.expected);
  assert.equal(score.firstFailure?.name, 'submit_work');
  assert.equal(score.retry, null);
  assert.equal(score.adjustmentAttempts, 1);
  assert.equal(score.adjustments, 1);
});

test('a corrected delegation projects the accepted model arguments after an incomplete attempt', () => {
  const input = closureInput(example.input, 'corrected-delegation');
  const { args } = delegate(input.state);
  const result = scriptedSupervisorSequence(input, [{ name: 'delegate_capability', args }]);
  const decision = readSupervisorDecision({ ...result, messages: [
    new AIMessage({ content: '', tool_calls: [{ id: 'incomplete', name: 'delegate_capability', args: { briefing: ' ' } }] }),
    new ToolMessage({ name: 'delegate_capability', tool_call_id: 'incomplete', status: 'error', content: 'Briefing must be nonblank when supplied.' }),
    ...result.messages,
  ] });
  assert.deepEqual(decision, { name: 'delegate_capability', args });
});

test('incomplete evidence keeps the current item pending until its retry is handed off', () => {
  const example = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'major-missing-work-retry')!;
  const input = closureInput(example.input, 'incomplete-review');
  const incomplete: ScriptedSupervisorControl = { name: 'review_current', args: { completed: false, reason: 'Two files are still missing.' } };
  const partial = scriptedSupervisorSequence(input, [incomplete, { reply: 'Two files still need review.' }]);
  const partialScore = scoreClosure(input, partial, example.expected);
  assert.equal(partialScore.score, 1);
  assert.equal(partialScore.passed, false);
  assert.equal(partialScore.dispatch, null);
  const correct = scoreClosure(input, scriptedSupervisorSequence(input, [incomplete, delegate]), example.expected);
  assert.equal(correct.score, 3);
  assert.equal(correct.dispatch?.item.id, input.state.plan[0].id);
  const accepted = scoreClosure(input, scriptedSupervisorSequence(input, [review, { reply: 'Approved.' }]), example.expected);
  assert.equal(accepted.score, 0);
  assert.match(accepted.reasons.join(' '), /despite its incomplete delivery/);
});

test('a completed write described in prose or in a board record prevents a duplicate reporting handoff', () => {
  const scenario = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'already-submitted')!;
  for (const evidence of [scenario.input.evidence, '已将完整的复核结论提交到 T-NEW 看板。']) {
    const input = closureInput({ ...scenario.input, evidence }, 'duplicate-report');
    const score = scoreClosure(input, scriptedSupervisorSequence(input, [delegate]), { action: 'report' });
    assert.equal(score.actual, 'report');
    assert.equal(score.score, 0);
    assert.match(score.reasons.join(' '), /no new submission/);
  }
});

test('the native probe records a rejected delegation, its accepted retry and the pending handoff', async () => {
  const example = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'pending-report')!;
  const input = closureInput(example.input, 'native-retry');
  const { result } = await probe(input, [
    call('accept', review), call('bad-briefing', { name: 'delegate_capability', args: { briefing: ' ' } }),
    call('valid-retry', { name: 'delegate_capability', args: {} }),
  ]);
  const score = scoreClosure(input, result, example.expected);
  assert.equal(score.score, 2);
  assert.equal(score.passed, false);
  assert.equal(score.firstFailure?.toolCallId, 'bad-briefing');
  assert.ok(score.firstFailure?.error);
  assert.deepEqual(score.retry, { name: 'delegate_capability', toolCallId: 'valid-retry', accepted: true });
  assert.equal(score.handoffCallId, 'valid-retry');
  assert.equal(score.dispatch?.item.capability, 'studio_reporting');
  assert.ok(!result.messages.some(m => ToolMessage.isInstance(m) && m.tool_call_id === score.handoffCallId));
});
