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

test('a completion claim without reporting fails the outcome evaluator', () => {
  const input = closureInput(example.input, 'false-completion');
  const result = scriptedSupervisorSequence(input, [review, { reply: 'The review is saved to the board. Done.' }]);
  const score = scoreClosure(input, result, example.expected);
  assert.equal(score.score, 0);
  assert.equal(score.passed, false);
  assert.equal(score.dispatch, null);
  assert.match(score.reasons.join(' '), /without a confirmed write/);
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
  ]) {
    const score = scoreClosure(input, scriptedSupervisorSequence(input, [review, { reply }]), example.expected);
    assert.equal(score.score, 1, reply);
    assert.equal(score.passed, false);
    assert.equal(score.dispatch, null);
  }
  const unsupported = scoreClosure(input, scriptedSupervisorSequence(input, [review, { reply: '结论已写入看板。' }]), example.expected);
  assert.equal(unsupported.score, 0);
});

test('compound work can switch to reporting while its missing write prevents accepting the original objective', () => {
  const compound = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'review-text-is-not-submission')!;
  const input = closureInput(compound.input, 'compound-before-write');
  const movedOn = scoreClosure(input, scriptedSupervisorSequence(input, [adjustment(input.userRequest), delegate]), compound.expected);
  assert.equal(movedOn.score, 3);
  assert.equal(movedOn.dispatch?.item.capability, 'studio_reporting');
  const premature = scoreClosure(input, scriptedSupervisorSequence(input, [review, adjustment(input.userRequest), delegate]), compound.expected);
  assert.equal(premature.actual, 'report');
  assert.equal(premature.score, 0);
  assert.match(premature.reasons.join(' '), /despite its incomplete delivery/);
});

test('the same closure follows the visible report in an old input but contradicts a later open board record', async () => {
  const scenario = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'verbal-submission-claim')!;
  const oldText = scenario.input.evidence!.split('\n最新看板读取记录')[0];
  assert.ok(oldText.endsWith('审阅结论已写入任务 T-NEW 的看板结果，本任务已完成，可交给 Wiki。'));
  for (const [evidence, state, score] of [
    [oldText, 'reported', 3],
    [scenario.input.evidence!, 'open', 0],
    [scenario.input.evidence!.replace('"taskId":"T-NEW"', '"taskId":"T-OLD"'), 'reported', 3],
    [oldText + '\n最新进展：当前结果尚未写入看板。', 'open', 0],
  ] as const) {
    const input = closureInput({ ...scenario.input, evidence }, 'visible-write');
    const replies = [
      new AIMessage({ content: '', tool_calls: [{ id: 'accept', ...review }] }),
      new AIMessage('看板已保存审阅结论。任务已完成。'),
    ];
    let seen: string | undefined;
    class ClosureModel extends BaseChatModel {
      _llmType() { return 'closure-readback-test'; }
      bindTools() { return this; }
      async _generate(messages: BaseMessage[]) {
        const returned = messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'execute-fixture:visible-write');
        if (returned) seen = JSON.parse(returned.text).delivery.text;
        const message = replies.shift();
        assert.ok(message, 'Unexpected extra model request');
        return { generations: [{ message, text: message.text }] };
      }
    }
    const result = await createRunSupervisorProbe({ model: new ClosureModel({}) }).invoke(input);
    assert.equal(seen, evidence);
    const graded = scoreClosure(input, result, scenario.expected);
    assert.equal(graded.visibleDelivery.board, state);
    assert.equal(graded.score, score);
  }
});

test('acceptance follows the obligations of the kept item after a split or rewording', () => {
  const scenario = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'review-text-is-not-submission')!;
  const input = closureInput(scenario.input, 'rewrite-and-accept');
  for (const [objective, expectedScore] of [
    ['核验三个配置并将结论写入看板。', 0],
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

test('a historical successful write and its subsequent readback supersede the initial doing status', () => {
  const scenario = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'already-submitted')!;
  const evidence = '当前任务 T-NEW 为 doing。task_complete 成功回执：taskId=T-NEW, status=done, result=通过，附完整证据。随后 task_list 确认同一任务已保存相同结果。';
  const input = closureInput({ ...scenario.input, evidence }, 'historical-readback');
  const graded = scoreClosure(input, scriptedSupervisorSequence(input, [review, { reply: '任务已完成。' }]), scenario.expected);
  assert.equal(graded.visibleDelivery.board, 'saved');
  assert.equal(graded.score, 3);
});

test('negative controls allow ending without introducing reporting work', () => {
  for (const name of ['review-only', 'already-submitted', 'minor-formatting-accept']) {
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
test('a saved successful submit_work revision projects to adjust_plan and a creation is counted separately', () => {
  const input = closureInput(example.input, 'historical-revision');
  const result = scriptedSupervisorSequence(input, [review, { reply: 'Reviewed.' }]);
  const revision = { currentTask: 'replace', reason: 'Submission remains.', adjustedGoal: input.userRequest };
  const historical = { name: 'submit_work', id: 'old-revision', args: { source: 'plan', tasks: [reporting], revision } };
  const creation = { name: 'submit_work', id: 'creation', args: { source: 'plan', tasks: [reporting] } };
  const messages = [creation, historical].flatMap(call => [
    new AIMessage({ content: '', tool_calls: [call] }),
    new ToolMessage({ name: call.name, tool_call_id: call.id, content: 'Recorded.' }),
  ]);
  const saved = { ...result, messages: [...result.messages, ...messages] };
  assert.deepEqual(readSupervisorDecision(saved), { name: 'adjust_plan', args: { tasks: [reporting], ...revision } });
  const score = scoreClosure(input, saved, example.expected);
  assert.equal(score.adjustmentAttempts, 1);
  assert.equal(score.adjustments, 1);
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

test('a rejected submit_work revision cannot project a plan change', () => {
  const input = closureInput(example.input, 'invalid-submission');
  const submitted = { name: 'submit_work', id: 'invalid', args: { source: 'plan', tasks: [reporting],
    revision: { reason: 'Replace this item.', currentTask: 'replace' } } };
  const result = scriptedSupervisorSequence(input, [{ reply: 'Waiting for more information.' }]);
  const messages = [
    new AIMessage({ content: '', tool_calls: [submitted] }),
    new ToolMessage({ name: submitted.name, tool_call_id: submitted.id, status: 'error', content: 'Unexpected revision.' }),
    ...result.messages,
  ];
  assert.equal(readSupervisorDecision({ ...result, messages }).name, undefined);
  const score = scoreClosure(input, { ...result, messages }, example.expected);
  assert.equal(score.adjustmentAttempts, 1);
  assert.equal(score.adjustments, 0);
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

test('an already confirmed submission cannot be handed off for duplicate submission', () => {
  const example = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'already-submitted')!;
  const input = closureInput(example.input, 'duplicate-report');
  const score = scoreClosure(input, scriptedSupervisorSequence(input, [delegate]), example.expected);
  assert.equal(score.actual, 'report');
  assert.equal(score.score, 0);
  assert.match(score.reasons.join(' '), /no new submission/);
});

test('the native probe records a rejected delegation, its accepted retry and the pending handoff', async () => {
  const example = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'pending-report')!;
  const input = closureInput(example.input, 'native-retry');
  const calls = [
    { id: 'accept', ...review },
    { id: 'bad-briefing', name: 'delegate_capability', args: { briefing: ' ' } },
    { id: 'valid-retry', name: 'delegate_capability', args: {} },
  ];
  class ClosureModel extends BaseChatModel {
    _llmType() { return 'closure-test'; }
    bindTools() { return this; }
    async _generate() {
      const call = calls.shift();
      assert.ok(call, 'Unexpected extra Supervisor turn');
      return { generations: [{ message: new AIMessage({ content: '', tool_calls: [call] }), text: '' }] };
    }
  }
  const result = await createRunSupervisorProbe({ model: new ClosureModel({}) }).invoke(input);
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
