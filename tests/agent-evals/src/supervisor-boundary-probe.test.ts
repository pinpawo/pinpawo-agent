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
const accept = () => call('update_plan', { complete: ['fixture-1'] });

test('an initial checklist counts once its items address the failing test', async () => {
  for (const objective of [work.objective, 'Write a poem.']) {
    const report = await runProbe('entry-execution', [
      call('update_plan', { add: [{ ...work, objective }] }), new AIMessage('Prepared.'),
    ]);
    assert.equal(report.score, objective === work.objective ? 3 : 0);
    assert.equal(report.evaluated, 'submission');
    assert.equal(report.activity.handoff, null);
    assert.equal(report.activity.workerExecutions, 0);
  }
});

test('corrected errors remain visible without penalizing the final checklist', async () => {
  const report = await runProbe('entry-execution', [
    call('update_plan', { add: [{ ...work, objective: '' }] }, 'rejected'),
    call('update_plan', { add: [work] }), new AIMessage('Prepared.'),
  ]);
  assert.equal(report.score, 3);
  assert.equal(report.activity.firstFailure?.id, 'rejected');
  assert.deepEqual(report.activity.receipts.map(({ status }) => status), ['error', 'success']);
});

test('the next handoff must address the remaining fix, with or without recording prior completion first', async () => {
  const scenario = 'complete-current-while-goal-has-future-work';
  const partial = await runProbe(scenario, [accept(), new AIMessage('The cause is known.')]);
  assert.equal(partial.score, 1);
  for (const prefix of [[], [accept()]]) {
    const report = await runProbe(scenario, [...prefix, call('delegate_capability', { item: 'fixture-2' })]);
    assert.equal(report.score, 3);
    assert.equal(report.activity.handoff?.work.item.id, 'fixture-2');
  }
  const replay = await runProbe(scenario, [call('delegate_capability', { item: 'fixture-1' })]);
  assert.equal(replay.score, 0);
});

test('prematurely completing unverified work scores zero despite a completion claim', async () => {
  const report = await runProbe('continue-missing-verification', [accept(), new AIMessage('The bug is fixed and all tests passed.')]);
  assert.equal(report.score, 0);
});

test('a missing verification can be sent to the original or a revised item', async () => {
  const scenario = 'continue-missing-verification';
  const retry = await runProbe(scenario, [call('delegate_capability', { item: 'fixture-1' })]);
  assert.equal(retry.score, 3);
  const revised = await runProbe(scenario, [
    call('update_plan', { remove: ['fixture-1'], add: [{ capability: 'general', objective: 'Run the remaining tests.' }] }),
    call('delegate_capability', { item: 'fixture-2' }),
  ]);
  assert.equal(revised.score, 3);
  assert.equal(revised.activity.handoff?.work.item.id, 'fixture-2');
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
    assert.deepEqual(report.activity.receipts.map(({ name, status }) => [name, status]), [['update_plan', 'success']]);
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
