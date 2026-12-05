import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { closureInput, scoreClosure } from './supervisor-delivery-closure';
import type { RunSupervisorState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import { readSupervisorDecision } from './supervisor-fixtures';
import { supervisorDeliveryClosureDataset } from './datasets/supervisor-delivery-closure';
import { currentPlanWorkForFixture, scriptedSupervisorSequence } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import type { ScriptedSupervisorControl } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';

const review: ScriptedSupervisorControl = { name: 'review_current', args: { completed: true, reason: 'Review content is complete.' } };
const reporting = { capability: 'studio_reporting', objective: 'Submit the complete review.' };
function delegate(plan: RunSupervisorState): Extract<ScriptedSupervisorControl, { name: 'delegate_capability' }> {
  return { name: 'delegate_capability', args: currentPlanWorkForFixture(plan, 'Execute the current objective.') };
}
const example = supervisorDeliveryClosureDataset.cases.find(c => c.name === 'review-text-is-not-submission')!;
function adjustment(goal: string): ScriptedSupervisorControl {
  return { name: 'adjust_plan', args: { tasks: [reporting], adjustedGoal: goal, reason: 'Submission remains.', currentTask: 'replace' } };
}

test('a completion claim without reporting fails the outcome evaluator', () => {
  const input = closureInput(example.input, 'false-completion');
  const result = scriptedSupervisorSequence(input, [review, { reply: 'The review is saved to the board. Done.' }]);
  assert.equal(scoreClosure(input, result, example.expected).passed, false);
});
test('actual reporting handoff passes regardless of natural-language wording', () => {
  const input = closureInput(example.input, 'reporting');
  const result = scriptedSupervisorSequence(input, [review, adjustment(input.userRequest), delegate]);
  assert.equal(scoreClosure(input, result, example.expected).passed, true);
});
test('negative controls allow ending without introducing reporting work', () => {
  for (const name of ['review-only', 'already-submitted']) {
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
  assert.equal(score.passed, true);
  assert.equal(score.adjustments, 1);
  assert.equal(score.adjustmentAttempts, 2);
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
