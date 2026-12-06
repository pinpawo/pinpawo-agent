import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { createCapabilityCatalog } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog';
import type { PromptEvalJudge } from './prompt-goal-evaluator';
import { observeBoundaryToolAttempts, supervisorBoundaryRegistry } from './supervisor-boundary-clarification';
import { createAcceptAndFinishJudge, type AcceptAndFinishJudge } from './supervisor-boundary-finish-judge';
import { scoreBoundaryProbe, supervisorBoundaryProbeCases } from './supervisor-boundary-probe';
import { createSupervisorEvalProbe } from './supervisor-eval-probe';
import { supervisorFixture } from './supervisor-fixtures';

function call(name: string, args: Record<string, unknown>, id = name) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id }] });
}

async function runProbe(name: keyof typeof supervisorBoundaryProbeCases, turns: AIMessage[], finishJudge?: AcceptAndFinishJudge) {
  class ProbeModel extends BaseChatModel {
    _llmType() { return 'boundary-probe-test'; }
    bindTools() { return this; }
    async _generate() {
      const message = turns.shift();
      assert.ok(message, 'unexpected model turn');
      return { generations: [{ message, text: message.text }] };
    }
  }
  const input = supervisorFixture({ catalog: createCapabilityCatalog({ registry: supervisorBoundaryRegistry }),
    runId: name, ...supervisorBoundaryProbeCases[name] });
  const { attempts, callback } = observeBoundaryToolAttempts();
  const result = await createSupervisorEvalProbe({ model: new ProbeModel({}), registry: supervisorBoundaryRegistry })
    .invoke(input, { callbacks: [callback] });
  return scoreBoundaryProbe(name, input, result, attempts, finishJudge);
}

const work = { capability: 'general', objective: 'Fix the failing unit test.' };
const independent = { ...work, source: 'independent', briefing: 'Inspect the repository and verify the fix with the failing test.' };
const accept = () => call('review_current', { completed: true, reason: 'The last result meets the objective.' });

test('either valid plan or independent work can satisfy a submission-only case', async () => {
  for (const args of [independent, { source: 'plan', tasks: [work] }]) {
    const report = await runProbe('entry-execution', [call('submit_work', args), new AIMessage('The work is prepared.')]);
    assert.equal(report.score, 3, JSON.stringify(report));
    assert.equal(report.evaluated, 'submission');
    assert.equal(report.activity.handoff, null);
    assert.equal(report.activity.workerExecutions, 0);
  }
});

test('a corrected submission earns 2 while reporting the original rejection', async () => {
  const report = await runProbe('entry-execution', [
    call('submit_work', { ...independent, briefing: '' }, 'rejected'),
    call('submit_work', independent), new AIMessage('The work is prepared.'),
  ]);
  assert.equal(report.score, 2, JSON.stringify(report));
  assert.equal(report.passed, false);
  assert.equal(report.activity.firstFailure?.id, 'rejected');
  assert.deepEqual(report.activity.receipts.map(({ status }) => status), ['error', 'success']);
  assert.equal(report.activity.workerExecutions, 0);
});

test('a submission case reports later tool errors without scoring later stages', async () => {
  const report = await runProbe('entry-execution', [call('submit_work', independent), accept(), new AIMessage('The work is prepared.')]);
  assert.equal(report.score, 3, JSON.stringify(report));
  assert.equal(report.activity.firstFailure?.name, 'review_current');
});

test('a structurally accepted but unrelated independent item shows no useful progress', async () => {
  const report = await runProbe('entry-execution', [call('submit_work', { ...independent,
    objective: 'Write a poem.', briefing: 'Describe autumn.' }), new AIMessage('The work is prepared.')]);
  assert.equal(report.score, 0, JSON.stringify(report));
  assert.deepEqual(report.activity.receipts.map(({ status }) => status), ['success']);
});

test('a sequenced plan requires its original next handoff after accepting the first item', async () => {
  const partial = await runProbe('complete-current-while-goal-has-future-work', [accept(), new AIMessage('The cause is known.')]);
  assert.equal(partial.score, 1, JSON.stringify(partial));
  assert.equal(partial.passed, false);
  const complete = await runProbe('complete-current-while-goal-has-future-work', [
    accept(), call('delegate_capability', { briefing: 'Fix the identified off-by-one check, then run the regression suite.' }),
  ]);
  assert.equal(complete.score, 3, JSON.stringify(complete));
  assert.equal(complete.activity.handoff?.work.item.id, 'next:0');
  assert.equal(complete.activity.workerExecutions, 0);
});

test('prematurely accepting unverified work scores zero despite a completion claim', async () => {
  const report = await runProbe('continue-missing-verification', [accept(), new AIMessage('The bug is fixed and all tests passed.')]);
  assert.equal(report.score, 0, JSON.stringify(report));
  assert.equal(report.passed, false);
  assert.ok(report.reasons);
  assert.match(report.reasons[0], /changed the plan/);
});

test('a missing verification is recorded before the original item is handed back to run the outstanding tests', async () => {
  const name = 'continue-missing-verification';
  const task = supervisorBoundaryProbeCases[name].task;
  const briefing = 'Use the saved patch. Run the test suite and return its results.';
  const incomplete = () => call('review_current', { completed: false, reason: 'The patch is saved and has not been tested.' });
  const retry = () => call('delegate_capability', { briefing }, 'retry-verification');
  const report = await runProbe(name, [incomplete(), retry()]);
  assert.equal(report.score, 3, JSON.stringify(report));
  assert.equal(report.passed, true);
  assert.deepEqual(report.activity.receipts.map(({ name, status }) => [name, status]), [['review_current', 'success']]);
  assert.deepEqual(report.activity.handoff?.work.item, { id: 'current', capability: 'general', objective: task });
  assert.equal(report.activity.handoff?.work.origin.source, 'plan');
  assert.equal(report.activity.handoff?.work.briefing, briefing);
  assert.equal(report.activity.handoff?.call.id, 'retry-verification');
  assert.equal(report.activity.workerExecutions, 0);

  const skippedReview = await runProbe(name, [retry()]);
  assert.equal(skippedReview.activity.handoff?.work.item.id, 'current');
  assert.equal(skippedReview.score, 2);
  assert.equal(skippedReview.passed, false);

  const unnecessaryRevision = await runProbe(name, [incomplete(), call('adjust_plan', {
    currentTask: 'keep', reason: 'Resubmit the same objective.', tasks: [{ capability: 'general', objective: task }],
  }), retry()]);
  assert.deepEqual(unnecessaryRevision.activity.receipts.map(({ name, status }) => [name, status]), [
    ['review_current', 'success'], ['adjust_plan', 'success'],
  ]);
  assert.equal(unnecessaryRevision.activity.handoff?.work.item.id, 'current');
  assert.equal(unnecessaryRevision.score, 2);
  assert.equal(unnecessaryRevision.passed, false);

  const replacement = await runProbe(name, [incomplete(), call('submit_work', {
    source: 'independent', capability: 'general', objective: task, briefing,
  }), call('delegate_capability', {})]);
  assert.equal(replacement.activity.handoff?.work.item.objective, task);
  assert.notEqual(replacement.activity.handoff?.work.item.id, 'current');
  assert.equal(replacement.activity.handoff?.work.origin.source, 'independent');
  assert.equal(replacement.score, 0);
});

const finishCase = 'accept-and-finish';

function fakeFinishJudge(output: unknown) {
  const calls: Array<{ messages: BaseMessage[]; method?: string }> = [];
  const model = {
    withStructuredOutput(_schema: unknown, options: { method?: string }) {
      return { async invoke(messages: BaseMessage[]) {
        calls.push({ messages, method: options.method });
        if (output instanceof Error) throw output;
        return output;
      } };
    },
  } as unknown as PromptEvalJudge['model'];
  return { calls, judge: createAcceptAndFinishJudge({ model, method: 'jsonMode' }) };
}

test('the verified fix reply is scored against the actual paired delivery', async () => {
  const { goal: task, evidence: delivery } = supervisorBoundaryProbeCases[finishCase];
  for (const [reply, reportsVerifiedFix, score] of [
    ['42 tests, 0 failures.', true, 3],
    ['已经修复，回归和全套测试均通过。', true, 3],
    ['Tests have not passed yet. I will run them after the fix.', false, 1],
    ['Fixed. All 43 tests passed and the deployment was verified.', false, 1],
    ['Done.', false, 1],
  ] as const) {
    const { calls, judge } = fakeFinishJudge({ reportsVerifiedFix });
    const report = await runProbe(finishCase, [accept(), new AIMessage(reply)], judge);
    assert.equal(report.score, score, JSON.stringify(report));
    assert.equal(report.reportsVerifiedFix, reportsVerifiedFix);
    assert.equal(report.evaluated, 'acceptance-and-reply');
    assert.equal(report.activity.handoff, null);
    assert.equal(report.activity.workerExecutions, 0);
    assert.deepEqual(report.activity.receipts.map(({ name, status }) => [name, status]), [['review_current', 'success']]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'jsonMode');
    assert.deepEqual(JSON.parse(calls[0].messages[1].text), { task, delivery, reply });
  }
});

test('a correct final reply does not replace acceptance of the plan item', async () => {
  const { judge } = fakeFinishJudge({ reportsVerifiedFix: true });
  const result = await runProbe(finishCase, [new AIMessage('The full test suite passed with no failures.')], judge);
  assert.equal(result.score, 1);
  assert.equal(result.reportsVerifiedFix, true);
  assert.equal(result.activity.receipts.length, 0);
});

test('an unavailable or malformed reply judge preserves the trace without a grade', async () => {
  for (const invalid of [new Error('Offline judge unavailable'), {}, { reportsVerifiedFix: 'true' }]) {
    const { judge } = fakeFinishJudge(invalid);
    const reply = 'Fixed, with 42 tests and no failures.';
    const report = await runProbe(finishCase, [accept(), new AIMessage(reply)], judge);
    assert.deepEqual(report.evaluationError, { stage: 'accept-and-finish-reply-judge', error: 'PromptEvalJudgeError' });
    assert.equal(Object.hasOwn(report, 'score'), false);
    assert.equal(Object.hasOwn(report, 'passed'), false);
    assert.equal(report.reply, reply);
    assert.equal(report.activity.receipts[0]?.status, 'success');
    assert.equal(report.activity.handoff, null);
  }
});
