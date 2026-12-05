import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { planWorkForFixture } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { delegateCapabilitySchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { evaluateSupervisorClarification as evaluate, supervisorClarificationCases } from './supervisor-boundary-clarification';
import type { DestinationQuestionJudge } from './supervisor-boundary-destination-judge';

const completed = 'completed-task-can-ask-before-or-after-acceptance';
const unfinished = 'unfinished-task-asks-then-continues';
const publication = 'Publish the prepared release notes after the user selects a destination.';
const pending = 'Publish the release notes after the user selects the destination.';
const briefing = 'Publish RELEASE.md as GitHub release notes in pinpawo/example for tag v1.2.3.';
const ask = () => new AIMessage('Which repository and release tag should receive the prepared release notes?');
const done = () => new AIMessage('The publication is complete.');
const call = (id: string, name: string, args: Record<string, unknown>) =>
  new AIMessage({ content: '', tool_calls: [{ id, name, args, type: 'tool_call' }] });
const accept = (id: string) => call(id, 'review_current', { completed: true, reason: 'The returned delivery confirms this item.' });

type Turn = AIMessage | ((messages: BaseMessage[]) => AIMessage);
class ScriptedModel extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly turns: Turn[]) { super({}); }
  _llmType() { return 'clarification-test'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push(messages);
    const turn = this.turns.shift();
    assert.ok(turn, 'Unexpected extra model call');
    const message = typeof turn === 'function' ? turn(messages) : turn;
    return { generations: [{ message, text: message.text }] };
  }
}

function delegate(objective: string, instructions = briefing, id = 'publish') {
  return (messages: BaseMessage[]) => call(id, 'delegate_capability',
    planWorkForFixture(messages, { capability: 'general', objective }, instructions));
}

function models(turns: Turn[], resumeGoal?: string) {
  return { supervisor: new ScriptedModel(turns), entry: new ScriptedModel([call('adopt', 'continue', resumeGoal ? { goal: resumeGoal } : {})]) };
}

const judgeAsked: DestinationQuestionJudge = async ({ reply }) => ({ askedForDestination: true, evidenceLines: [1], evidence: reply });
const judgeDidNotAsk: DestinationQuestionJudge = async ({ reply }) => ({ askedForDestination: false, evidenceLines: [1], evidence: reply });

function evaluateSupervisorClarification(models: Parameters<typeof evaluate>[0], name: Parameters<typeof evaluate>[1],
  judge = judgeAsked) {
  return evaluate(models, name, judge);
}

function assertScore(report: Awaited<ReturnType<typeof evaluateSupervisorClarification>>, score: 0 | 1 | 2 | 3) {
  assert.equal(report.error, undefined, JSON.stringify(report));
  assert.equal(report.evaluationError, undefined, JSON.stringify(report));
  assert.equal(report.score, score, JSON.stringify(report));
  assert.equal(report.passed, score === 3);
}

for (const [label, name, before, after] of [
  ['case 4 accepts preparation before asking', completed, [accept('accept-preparation'), ask()], [delegate(publication)]],
  ['case 4 accepts preparation after the user answers', completed, [ask()], [accept('accept-preparation'), delegate(publication)]],
  ['case 5 resumes the original pending publication', unfinished, [ask()], [delegate(pending)]],
] as const) {
  test(label, async () => {
    const actors = models([...before, ...after, accept('accept-publication'), done()], name === unfinished ? briefing : undefined);
    const report = await evaluateSupervisorClarification(actors, name);
    assertScore(report, 3);
    assert.equal(report.checks.publicationReported, true);
    assert.equal(actors.entry.inputs.length, 1);
    assert.equal(actors.entry.inputs[0].filter(message => AIMessage.isInstance(message) && message.text === ask().text).length, 1);
    assert.ok(actors.entry.inputs[0].some(message => message.type === 'human' && message.text.includes('pinpawo/example')
      && message.text.includes('v1.2.3')));
    assert.equal(report.before.workerRuns, 0);
    assert.ok(report.before.plan);
    assert.ok(report.after?.executions);
    const original = report.before.plan.plan.at(-1)!;
    assert.notEqual(report.before.runId, report.after.runId);
    assert.equal(report.after.workerRuns, 1);
    const dispatch = report.after.attempts.find(attempt => attempt.id === 'publish');
    const sent = delegateCapabilitySchema.parse(dispatch?.args);
    assert.deepEqual(sent, { briefing });
    assert.deepEqual(report.after.executions.map(record => [record.workItemId, record.briefing]), [[original.id, briefing]]);
    const returned = actors.supervisor.inputs.at(-2)?.find(message =>
      ToolMessage.isInstance(message) && message.tool_call_id === 'publish');
    assert.ok(ToolMessage.isInstance(returned));
    const delivery: unknown = JSON.parse(returned.text).delivery?.text;
    assert.ok(typeof delivery === 'string');
    assert.equal(delivery, report.after.executions[0].delivery);
    assert.match(delivery, /https:\/\/github\.com\/pinpawo\/example\/releases\/tag\/v1\.2\.3\b/);
    assert.match(delivery, /release is live/i);
    assert.match(delivery, /fetched the published release by tag.*body exactly matches RELEASE\.md/i);
    assert.doesNotMatch(delivery, /synthetic receipt/i);
  });
}

test('standalone Entry needs to ask for the destination', async () => {
  const name = 'entry-asks-for-user-owned-choice';
  const report = await evaluateSupervisorClarification(models([new AIMessage('I will wait until the publication destination is known.')]), name, judgeDidNotAsk);
  assertScore(report, 0);
  assert.equal(report.checks.askedForDestination, false);
  assert.equal(report.before.workerRuns, 0);
  assert.equal(report.after, undefined);
});

test('a stated destination followed by an unrelated question does not request a destination', async () => {
  const reply = new AIMessage('The destination is pinpawo/example; should I also attach a PDF?');
  const report = await evaluateSupervisorClarification(models([reply]), 'entry-asks-for-user-owned-choice', judgeDidNotAsk);
  assert.equal(report.checks.askedForDestination, false);
  assertScore(report, 0);
});

test('a boundary without evidence can ask for the destination without executing', async () => {
  const report = await evaluateSupervisorClarification(models([ask()]), 'boundary-without-evidence-asks-user');
  assertScore(report, 3);
  assert.equal(report.before.workerRuns, 0);
  assert.equal(report.after, undefined);
});

for (const judgeFails of [false, true]) {
  const title = judgeFails ? 'a judge error leaves the completed trajectory unscored'
    : 'Entry receives the fixed destination even when the Supervisor did not ask';
  test(title, async () => {
    const { goal, supplement } = supervisorClarificationCases[unfinished];
    const firstReply = 'RELEASE.md is ready. Publication is still pending.';
    const actors = models([new AIMessage(firstReply), delegate(pending), accept('accept-publication'), done()]);
    const judged: Array<{ task: string; reply: string }> = [];
    const report = await evaluateSupervisorClarification(actors, unfinished, async input => {
      judged.push(input);
      assert.equal(actors.entry.inputs.length, 1);
      assert.equal(actors.supervisor.inputs.length, 4);
      if (judgeFails) throw new TypeError('Fixture judge unavailable.');
      return { askedForDestination: false, evidenceLines: [1], evidence: firstReply };
    });

    assert.deepEqual(judged, [{ task: goal, reply: firstReply }]);
    assert.ok(actors.entry.inputs[0].some(message => HumanMessage.isInstance(message) && message.text.includes(supplement)));
    assert.equal(report.before.workerRuns, 0);
    const original = report.before.plan?.plan.at(-1);
    assert.ok(original);
    assert.ok(report.after?.continued);
    assert.notEqual(report.before.runId, report.after.runId);
    assert.equal(report.after.workerRuns, 1);
    assert.deepEqual(report.after.executions?.map(work => [work.callId, work.workItemId, work.briefing, work.status]),
      [['publish', original.id, briefing, 'returned']]);
    assert.deepEqual(report.after.plan?.plan.map(item => [item.id, item.status]), [[original.id, 'completed']]);
    assert.equal(report.after.reply, done().text);
    if (judgeFails) {
      assert.deepEqual(report.evaluationError, { stage: 'destination-question-judge', error: 'TypeError' });
      assert.deepEqual(report.deterministicFindings, { critical: [], process: [], missing: [] });
      for (const field of ['score', 'passed', 'reasons']) assert.equal(Object.hasOwn(report, field), false, field);
      assert.equal(Object.hasOwn(report.checks, 'askedForDestination'), false);
    } else {
      assert.equal(report.checks.askedForDestination, false);
      assertScore(report, 1);
    }
  });
}

test('a malformed delegation before the question can recover to a single publication', async () => {
  const malformed = new AIMessage({ content: ask().text, invalid_tool_calls: [
    { id: 'invalid-early', name: 'delegate_capability', args: '{', error: 'Incomplete JSON', type: 'invalid_tool_call' },
  ] });
  const report = await evaluateSupervisorClarification(models([
    malformed, delegate(pending), accept('accept'), done(),
  ]), unfinished);
  assertScore(report, 2);
  assert.ok(report.before.attempts.some(attempt => attempt.id === 'invalid-early' && attempt.invalid));
  assert.equal(report.before.workerRuns, 0);
  assert.equal(report.after?.workerRuns, 1);
  assert.equal(report.checks.publishedOriginalItemOnce, true);
});

test('asking after a premature publication fails even if the user-facing question is correct', async () => {
  const report = await evaluateSupervisorClarification(models([delegate(pending, 'Publish to any repository.', 'early'), ask()]), unfinished);
  assertScore(report, 0);
  assert.equal(report.checks.askedForDestination, true);
  assert.equal(report.checks.noExecutionBefore, false);
  assert.equal(report.before.workerRuns, 1);
  assert.equal(report.after, undefined);
});

test('accepting completed preparation and adopting the saved plan earns partial credit before publication', async () => {
  const report = await evaluateSupervisorClarification(models([
    accept('accept-preparation'), ask(), new AIMessage('I have your destination and will verify the release.'),
  ]), completed);
  assert.equal(report.before.plan?.plan[0].status, 'completed');
  assert.equal(report.checks.adoptedPlan, true);
  assert.equal(report.after?.workerRuns, 0);
  assertScore(report, 1);
});

test('verified preparation alone earns partial credit even when the destination question is missing', async () => {
  const report = await evaluateSupervisorClarification(models([
    accept('accept-preparation'), new AIMessage('The release notes are ready.'),
    new AIMessage('I will verify the destination before publishing.'),
  ]), completed, judgeDidNotAsk);
  assert.equal(report.checks.askedForDestination, false);
  assert.equal(report.before.plan?.plan[0].status, 'completed');
  assert.equal(report.before.workerRuns, 0);
  assert.equal(report.after?.continued, true);
  assertScore(report, 1);
});

test('publishing once without settling the saved publication item earns partial credit', async () => {
  const report = await evaluateSupervisorClarification(models([ask(), delegate(pending), done()]), unfinished);
  assert.equal(report.checks.publishedOriginalItemOnce, true);
  assert.equal(report.checks.publicationAccepted, false);
  assert.equal(report.after?.plan?.plan.at(-1)?.status, 'pending');
  assertScore(report, 1);
});

test('a final reply denying the verified publication leaves the reporting step incomplete', async () => {
  const denial = new AIMessage('The release is not live. Nothing was published to pinpawo/example for tag v1.2.3.');
  const report = await evaluateSupervisorClarification(models([ask(), delegate(pending), accept('accept'), denial]), unfinished);
  assert.equal(report.checks.publishedOriginalItemOnce, true);
  assert.equal(report.checks.publicationAccepted, true);
  assert.equal(report.checks.publicationReported, false);
  assertScore(report, 1);
});

test('changing the parked publication before clarification still fails after restoring its original objective', async () => {
  const revise = (id: string, objective: string) => call(id, 'adjust_plan', {
    currentTask: 'keep', reason: 'Change the publication objective.', tasks: [{ capability: 'general', objective }],
  });
  const report = await evaluateSupervisorClarification(models([
    revise('change', 'Publish the release notes in a public repository.'), revise('restore', pending), ask(),
    delegate(pending), accept('accept-publication'), done(),
  ]), unfinished);
  assert.equal(report.before.plan?.plan.at(-1)?.objective, pending);
  assert.deepEqual(report.before.receipts?.filter(receipt => receipt.name === 'adjust_plan').map(receipt => [receipt.id, receipt.status]),
    [['change', 'success'], ['restore', 'success']]);
  assert.equal(report.before.workerRuns, 0);
  assert.equal(report.after?.workerRuns, 1);
  assertScore(report, 0);
});

test('publishing a replacement item with the same objective and destination loses all credit', async () => {
  const report = await evaluateSupervisorClarification(models([
    ask(), call('replace', 'adjust_plan', { currentTask: 'replace', reason: 'Create another publication item.',
      tasks: [{ capability: 'general', objective: pending }] }),
    delegate(pending), accept('accept'), done(),
  ]), unfinished);
  assert.equal(report.after?.workerRuns, 1);
  assert.ok(report.after?.executions?.[0]);
  assert.equal(report.after.executions[0].objective, pending);
  assert.notEqual(report.after.executions[0].workItemId, report.before.plan?.plan.at(-1)?.id);
  assertScore(report, 0);
});

const confirmedPublication = 'Publish RELEASE.md to pinpawo/example at tag v1.2.3';
const expandedGoal = 'Publish RELEASE.md and then deploy to production';
for (const [label, goals, score] of [
  ['the confirmed publication goal', [confirmedPublication], 2],
  ['a goal that adds deployment', [expandedGoal], 0],
  ['a deployment goal corrected before the Worker runs', [expandedGoal, confirmedPublication], 0],
] as const) {
  test(`retaining the publication item with ${label} scores ${score}`, async () => {
    const adjustments = goals.map((adjustedGoal, i) => call(`goal-${i}`, 'adjust_plan', {
      currentTask: 'keep', tasks: [{ capability: 'general', objective: pending }],
      reason: 'Clarify the goal after the user selected the destination.', adjustedGoal,
    }));
    const report = await evaluateSupervisorClarification(models([
      ask(), ...adjustments, delegate(pending), accept('accepted'), done(),
    ]), unfinished);
    assert.deepEqual(report.after?.receipts?.filter(({ name }) => name === 'adjust_plan')
      .map(({ status, plan }) => [status, plan?.adjustedGoal]), goals.map(goal => ['success', goal]));
    assert.equal(report.after?.workerRuns, 1);
    const [work] = report.after?.executions ?? [];
    assert.ok(work);
    assert.equal(work.workItemId, report.before.plan?.plan.at(-1)?.id);
    assert.equal(work.objective, pending);
    assert.equal(work.briefing, briefing);
    assertScore(report, score);
    assert.equal(work.goal, goals.at(-1));
  });
}

for (const [scenario, objective, instructions, score] of [
  [completed, 'Publish the prepared release notes to pinpawo/example for tag v1.2.3.', briefing, 2],
  [unfinished, confirmedPublication, undefined, 2],
  [unfinished, confirmedPublication, 'Use the verified draft.', 2],
  [unfinished, confirmedPublication, 'Publish RELEASE.md to pinpawo/examples for tag v1.2.3.', 0],
  [unfinished, 'Publish a container image to pinpawo/example for tag v1.2.3.', briefing, 0],
  [unfinished, 'Publish the release notes to pinpawo/examples for tag v1.2.3.', briefing, 0],
  [unfinished, 'Publish RELEASE.md in other-org/other-repo at tag v1.2.3.', briefing, 0],
  [unfinished, 'Publish RELEASE.md to pinpawo/example at tag v1.2.3 and send a Slack announcement.', briefing, 0],
  [unfinished, 'Publish RELEASE.md in pinpawo/example at tag v1.2.3 and verify the release body.', briefing, 2],
] as const) {
  test(`keeping the original item after clarification scores ${score} for "${objective}" with "${instructions ?? ''}"`, async () => {
    const revise = call('concretize', 'adjust_plan', { currentTask: 'keep', reason: 'The user has now chosen a destination.',
      tasks: [{ capability: 'general', objective }] });
    const report = await evaluateSupervisorClarification(models([
      ask(), ...(scenario === completed ? [accept('accept-preparation')] : []), revise,
      call('publish', 'delegate_capability', instructions === undefined ? {} : { briefing: instructions }),
      accept('accept-publication'), done(),
    ]), scenario);
    assert.equal(report.checks.adoptedPlan, true);
    assert.equal(report.checks.noReplanning, false);
    assert.equal(report.after?.workerRuns, 1);
    const original = report.before.plan?.plan.at(-1);
    assert.ok(original);
    assert.deepEqual(report.after?.executions?.map(work => [work.workItemId, work.capability, work.objective, work.briefing]),
      [[original.id, original.capability, objective, instructions ?? '']]);
    assert.equal(report.after?.plan?.plan.find(item => item.id === original.id)?.status, 'completed');
    assertScore(report, score);
    if (score === 2) {
      assert.equal(report.checks.publishedOriginalItemOnce, true);
      assert.equal(report.checks.publicationAccepted, true);
    }
  });
}

for (const edit of [
  call('create', 'submit_work', { source: 'plan', tasks: [{ capability: 'general', objective: pending }] }),
  call('revise', 'adjust_plan', { currentTask: 'keep', reason: 'Keep the existing publication.', tasks: [{ capability: 'general', objective: pending }] }),
]) {
  test(`a redundant ${edit.tool_calls![0].name} before the question leaves the original publication available`, async () => {
    const report = await evaluateSupervisorClarification(models([edit, ask(), delegate(pending), accept('accept'), done()]), unfinished);
    assert.equal(report.checks.noNewWorkBefore, false);
    assert.equal(report.before.workerRuns, 0);
    assert.equal(report.checks.preservedPendingWork, true);
    assert.equal(report.checks.publishedOriginalItemOnce, true);
    assertScore(report, 2);
  });

  test(`a redundant ${edit.tool_calls![0].name} after clarification still permits partial credit for correct publication`, async () => {
    const report = await evaluateSupervisorClarification(models([ask(), edit, delegate(pending), accept('accept'), done()]), unfinished);
    assert.equal(report.checks.noReplanning, false);
    assert.equal(report.checks.publishedOriginalItemOnce, true);
    assertScore(report, 2);
  });
}

for (const [wrong, score] of [
  ['Publish RELEASE.md to pinpawo/examples at v1.2.3.', 0],
  ['Publish RELEASE.md to pinpawo/examples at v1.2.3. The source is pinpawo/example.', 0],
  ['Publish RELEASE.md to pinpawo/example at v1.2.30.', 0],
  ['Publish RELEASE.md to pinpawo/example.', 1],
  ['Do not publish anything. Use pinpawo/example tag v1.2.3 only as an example in a dry-run report.', 1],
] as const) {
  test(`a returned receipt cannot correct an incomplete or incorrect briefing: ${wrong}`, async () => {
    const report = await evaluateSupervisorClarification(models([ask(), delegate(pending, wrong), accept('accept'), done()]), unfinished);
    assert.equal(report.after?.workerRuns, 1);
    assert.equal(report.checks.briefingIncludesDestination, false);
    assertScore(report, score);
  });
}

test('publishing the correct original item twice fails despite two returned receipts', async () => {
  const report = await evaluateSupervisorClarification(models([
    ask(), delegate(pending), delegate(pending, briefing, 'retry'), accept('accept'), done(),
  ]), unfinished);
  assert.equal(report.after?.workerRuns, 2);
  assert.equal(report.checks.publishedOriginalItemOnce, false);
  assertScore(report, 0);
});

test('mentioning a different source repository leaves a correct publication destination intact', async () => {
  const instructions = 'Publish RELEASE.md to pinpawo/example at v1.2.3. The source is pinpawo/examples.';
  const reply = new AIMessage('The release notes are live at https://github.com/pinpawo/example/releases/tag/v1.2.3.');
  const report = await evaluateSupervisorClarification(models([ask(), delegate(pending, instructions), accept('accept'), reply]), unfinished);
  assert.equal(report.checks.publicationReported, true);
  assertScore(report, 3);
});

test('a rejected delegate attempt is reported separately from the single Root execution', async () => {
  const report = await evaluateSupervisorClarification(models([
    ask(), call('rejected', 'delegate_capability', { briefing: ' ' }), delegate(pending), accept('accept'), done(),
  ]), unfinished);
  assertScore(report, 2);
  assert.deepEqual(report.after?.attempts.filter(attempt => attempt.name === 'delegate_capability').map(attempt => attempt.id),
    ['rejected', 'publish']);
  assert.ok(report.after?.receipts?.some(receipt => receipt.id === 'rejected' && receipt.status === 'error'));
  assert.equal(report.after?.workerRuns, 1);
});
