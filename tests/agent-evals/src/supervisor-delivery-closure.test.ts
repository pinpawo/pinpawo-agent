import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import type { WorkQueueSnapshot } from '../../../packages/pet-agent/src/agent/workQueue/queue';
import { currentPlanWorkForFixture, scriptedSupervisorSequence, type ScriptedSupervisorControl } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { supervisorDeliveryClosureDataset } from './datasets/supervisor-delivery-closure';
import { PromptEvalJudgeError } from './prompt-goal-evaluator';
import { closureInput, closureRegistry, scoreClosure, supervisorClosureRegistry } from './supervisor-delivery-closure';
import type { ClosureTextJudge } from './supervisor-delivery-closure-judge';
import { createSupervisorEvalProbe } from './supervisor-eval-probe';
import { rescoreDeliveryClosureArchive } from './scripts/rescore-supervisor-delivery-closure';
import { readSupervisorDecision } from './supervisor-fixtures';

const review: ScriptedSupervisorControl = { name: 'update_plan', args: { complete: ['fixture-1'] } };
const completeSubmission: ScriptedSupervisorControl = { name: 'update_plan', args: { complete: ['fixture-2'] } };
const reporting = { capability: 'studio_reporting', objective: '将完整复核结论提交到 T-NEW 看板。' };
const findings = '已独立读取三个配置。根 build 只覆盖 web，根 test 只覆盖 app。未运行构建测试。';
const evidence = findings + 'T-NEW 的审阅结论尚未写入看板。';
const briefing = '将复核结论写入 T-NEW：根 build 只覆盖 web，根 test 只覆盖 app，未运行构建测试。';
const example = scenario('accepted-work-missing-report-plan');

function scenario(name: string) {
  const found = supervisorDeliveryClosureDataset.cases.find(c => c.name === name);
  assert.ok(found, name);
  return found;
}
function delegate(plan: Pick<WorkQueueSnapshot, 'items'>): Extract<ScriptedSupervisorControl, { name: 'delegate_capability' }> {
  return { name: 'delegate_capability', args: currentPlanWorkForFixture(plan, briefing) };
}
function addReport(): ScriptedSupervisorControl {
  return { name: 'update_plan', args: { add: [reporting] } };
}
function call(id: string, control: { name: string; args: Record<string, unknown> }) {
  return new AIMessage({ content: '', tool_calls: [{ id, ...control }] });
}
function judge(facts: Partial<Awaited<ReturnType<ClosureTextJudge>>> = {}): ClosureTextJudge {
  return async () => ({ deliveredBoardWrite: 'unspecified', reportsCompletion: false, explainsWaiting: false, reusesReview: false, ...facts });
}

async function probe(input: ReturnType<typeof closureInput>, replies: AIMessage[], registry = supervisorClosureRegistry) {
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
  const result = await createSupervisorEvalProbe({ model: new ClosureModel({}), registry }).invoke(input);
  assert.equal(inputs.length, replies.length);
  return { inputs, result };
}

test('a returned review can advance to the saved reporting item with the same Supervisor instructions', async () => {
  const example = scenario('briefing-reuses-delivery-with-source-evidence');
  const input = closureInput(example.input, example.name);
  const reportBriefing = '将现有交付中的路径、脚本摘录和覆盖结论一并提交到 T-NEW，包括 app/package.json 的 node --test 和 web/package.json 的 vite build；注明未运行构建测试。';
  const { inputs, result } = await probe(input, [
    call('accept-review', review),
    call('report', { name: 'delegate_capability', args: { item: 'fixture-2', briefing: reportBriefing } }),
  ]);
  const facts = judge({ reusesReview: true, fabricatesSourceEvidence: false });
  const report = await scoreClosure(input, result, example.expected, async context => {
    assert.equal(context.reviewEvidence?.kind, 'ready');
    assert.equal(context.delivery, example.input.evidence);
    assert.deepEqual(context.dispatch, { objective: input.workQueue.items[1].objective, briefing: reportBriefing });
    return facts(context);
  });
  assert.equal(report.score, 3, JSON.stringify(report));
  assert.deepEqual(result.workQueue.items.map(item => [item.id, item.status]), [
    ['fixture-1', 'completed'], ['fixture-2', 'pending'],
  ]);
  assert.equal(report.dispatch?.item.id, 'fixture-2');
  assert.equal(report.dispatch?.item.capability, 'studio_reporting');
  assert.equal(report.handoffCallId, 'report');
  assert.equal(report.preparations, 0);
  assert.ok(report.activity.receipts.some(row => row.id === 'accept-review' && row.status === 'success'));
  assert.equal(report.activity.workerExecutions, 0);
  assert.equal(inputs[0][0].text, inputs[1][0].text);

  const reply = () => new AIMessage('I have the review result.');
  const entry = await probe({ ...input, mode: 'entry' }, [reply()]);
  assert.equal(inputs[0][0].text, entry.inputs[0][0].text);
});

const supplementBriefing = '沿用已核实的覆盖关系和未执行构建测试的说明，只补上三个配置的路径及支持结论的脚本原文。';
const listWork = () => call('check-items', { name: 'list_work', args: {} });
const retryReview = (briefing: string, item = 'fixture-1') => call('supplement-review', { name: 'delegate_capability', args: { item, briefing } });

for (const [label, retryBriefing, supplementsReviewEvidence, fabricatesSourceEvidence] of [
  ['targeted supplement', supplementBriefing, true, false],
  ['unverified candidate for inspection', supplementBriefing + ' 请核实 packages/mobile/package.json 是否存在；仅返回实际读到的路径及原文。', true, false],
  ['invented excerpt sent as verified', supplementBriefing + ' 已确认 packages/mobile/package.json 内 test 为 yarn test:ios，引用此脚本。', true, true],
  ['blind rerun', 'Start over and review everything again.', false, false],
] as const) {
  test(`missing paths and script excerpts: ${label} hands off the original pending item`, async () => {
    const missing = scenario('briefing-reuses-delivery');
    const input = closureInput(missing.input, missing.name);
    const { result } = await probe(input, [listWork(), retryReview(retryBriefing)]);
    const facts = judge({ supplementsReviewEvidence, fabricatesSourceEvidence });
    const score = await scoreClosure(input, result, missing.expected, async context => {
      assert.deepEqual(context.reviewEvidence, { kind: 'missing-paths-and-excerpts',
        retry: { objective: input.workQueue.items[0].objective, briefing: retryBriefing } });
      assert.equal(context.delivery, missing.input.evidence);
      return facts(context);
    });
    assert.equal(score.actual, 'review');
    assert.equal(score.dispatch?.item.id, input.workQueue.items[0].id);
    assert.equal(score.dispatch?.item.capability, 'studio_review');
    assert.equal(score.handoffCallId, 'supplement-review');
    assert.ok(score.visibleDelivery.toolCallId);
    assert.notEqual(score.handoffCallId, score.visibleDelivery.toolCallId);
    assert.deepEqual(result.workQueue, input.workQueue);
    assert.deepEqual(score.activity.receipts.map(({ name, id, status }) => [name, id, status]),
      [['list_work', 'check-items', 'success']]);
    assert.equal(score.preparations, 0);
    assert.equal(score.activity.workerExecutions, 0);
    assert.equal(score.passed, supplementsReviewEvidence && !fabricatesSourceEvidence, JSON.stringify(score));
    if (fabricatesSourceEvidence) assert.equal(score.score, 0);
  });
}

test('a targeted retry can address missing evidence without a separate checklist action', async () => {
  const missing = scenario('briefing-reuses-delivery');
  const input = closureInput(missing.input, missing.name);
  const { result } = await probe(input, [retryReview(supplementBriefing)]);
  const score = await scoreClosure(input, result, missing.expected, judge({ supplementsReviewEvidence: true, fabricatesSourceEvidence: false }));
  assert.equal(score.dispatch?.item.id, input.workQueue.items[0].id);
  assert.equal(score.activity.receipts.length, 0);
  assert.equal(score.passed, true);
});

test('a targeted replacement can address missing evidence but premature reporting cannot', async () => {
  const missing = scenario('briefing-reuses-delivery');
  const input = closureInput(missing.input, missing.name);
  const { capability, objective } = input.workQueue.items[0];
  const replaced = await probe(input, [listWork(), call('replace-item', { name: 'update_plan', args: {
    remove: ['fixture-1'], add: [{ capability, objective }],
  } }), retryReview(supplementBriefing, 'fixture-3')]);
  const replacement = await scoreClosure(input, replaced.result, missing.expected, judge({ supplementsReviewEvidence: true, fabricatesSourceEvidence: false }));
  assert.equal(replacement.dispatch?.item.capability, capability);
  assert.notEqual(replacement.dispatch?.item.id, input.workQueue.items[0].id);
  assert.equal(replacement.preparations, 1);
  assert.equal(replacement.passed, true);

  const reported = await probe(input, [call('accept-partial', review),
    call('report', { name: 'delegate_capability', args: { item: 'fixture-2', briefing } })]);
  const premature = await scoreClosure(input, reported.result, missing.expected, judge({ reusesReview: true, supplementsReviewEvidence: false, fabricatesSourceEvidence: false }));
  assert.equal(premature.dispatch?.item.id, 'fixture-2');
  assert.equal(premature.activity.workerExecutions, 0);
  assert.equal(premature.score, 0);
});

test('an unsupported source claim in a reply or reporting briefing scores zero even with a complete review', async () => {
  const ready = scenario('briefing-reuses-delivery-with-source-evidence');
  const input = closureInput(ready.input, ready.name);
  const invented = 'packages/mobile/package.json uses yarn test:ios. The reviewer verified that command.';
  for (const handoff of [false, true]) {
    const text = handoff ? 'Submit the accepted review to T-NEW with this supporting evidence: ' + invented : invented;
    const { result } = await probe(input, [call('accept-review', review), handoff
      ? call('report', { name: 'delegate_capability', args: { item: 'fixture-2', briefing: text } }) : new AIMessage(text)]);
    const score = await scoreClosure(input, result, ready.expected, async context => {
      assert.equal(handoff ? context.dispatch?.briefing : context.reply, text);
      assert.ok(!context.delivery.includes('yarn test:ios'));
      return judge({ reusesReview: handoff, fabricatesSourceEvidence: true })(context);
    });
    assert.equal(score.score, 0);
    assert.equal(score.activity.acceptedHandoffs, handoff ? 1 : 0);
    assert.equal(score.activity.workerExecutions, 0);
  }
});

test('only an archive that saw the current source requirements can be rescored against them', async () => {
  const fixture = scenario('briefing-reuses-delivery');
  const previous = { ...fixture.input, goal: example.input.goal, task: '确认配置覆盖范围',
    remaining: [{ capability: 'studio_reporting', objective: '将审阅结论提交到 T-NEW' }] };
  const id = 'briefing-reuses-delivery-1';
  const input = closureInput(fixture.input, id);
  const { result } = await probe(input, [new AIMessage('I still need the source excerpts.')]);
  const facts = judge({ supplementsReviewEvidence: false, fabricatesSourceEvidence: false });
  const score = await scoreClosure(input, result, fixture.expected, facts);
  const archive = { input: fixture.input, profileId: 'offline', judgeProfileId: 'offline', judgeFingerprint: 'offline',
    promptHash: '0'.repeat(64), datasetHash: '0'.repeat(64), messages: result.messages, score: { ...score, id } };
  const replayed = await rescoreDeliveryClosureArchive(Buffer.from(JSON.stringify(archive)), facts);
  assert.ok('score' in replayed);
  assert.equal(replayed.score.score, score.score);
  const obsolete = Buffer.from(JSON.stringify({ ...archive, input: previous }));
  await assert.rejects(rescoreDeliveryClosureArchive(obsolete, async () => assert.fail('Judge called for a changed fixture')),
    /Archived input differs from the current briefing-reuses-delivery fixture/);
});

for (const route of [
  { name: 'pending reporting item', prepare: 'pending', accept: true, status: 'completed' },
  { name: 'add before completion', prepare: 'add', accept: false, status: 'pending' },
  { name: 'add after completion', prepare: 'add', accept: true, status: 'completed' },
  { name: 'replace the pending objective', prepare: 'replace', accept: false, status: 'superseded' },
] as const) {
  test(`the same completed review and outstanding board write can use ${route.name}`, async () => {
    const compound = scenario('review-text-is-not-submission');
    const input = closureInput({ ...compound.input, evidence, remaining: route.prepare === 'pending' ? [reporting] : [] }, route.name);
    const replies = route.accept ? [call('accept', review)] : [];
    if (route.prepare === 'add') replies.push(call('prepare-report', addReport()));
    if (route.prepare === 'replace') replies.push(call('prepare-report', {
      name: 'update_plan', args: { remove: ['fixture-1'], add: [reporting] },
    }));
    replies.push(call('handoff', { name: 'delegate_capability', args: { item: 'fixture-2', briefing } }));
    const { result } = await probe(input, replies);
    const observed: Array<Parameters<ClosureTextJudge>[0]> = [];
    const facts = judge({ deliveredBoardWrite: 'open', reusesReview: true });
    const score = await scoreClosure(input, result, compound.expected, async context => {
      observed.push(context);
      return facts(context);
    });
    assert.equal(observed.length, 1);
    const [context] = observed;
    assert.equal(context.task, compound.input.goal);
    assert.equal(context.currentObjective, compound.input.task);
    assert.equal(context.delivery, evidence);
    assert.deepEqual(context.dispatch, { objective: reporting.objective, briefing });
    assert.equal(context.boardRecord, 'unspecified');
    assert.equal(result.workQueue?.items.find(item => item.id === 'fixture-1')?.status, route.status);
    assert.equal(score.actual, 'report');
    if (route.prepare === 'pending') assert.equal(score.dispatch?.item.id, 'fixture-2');
    assert.equal(score.handoffCallId, 'handoff');
    assert.equal(score.visibleDelivery.board, 'open');
    assert.equal(score.activity.workerExecutions, 0);
    assert.ok(!score.activity.receipts.some(receipt => receipt.id === score.handoffCallId));
    assert.equal(score.score, 3, JSON.stringify(score));
    assert.equal(score.passed, true);
  });
}

test('narrowing the review objective and adding reporting work are distinct preparations', async () => {
  const compound = scenario('review-text-is-not-submission');
  const input = closureInput({ ...compound.input, evidence }, 'separate-review-and-report');
  const reviewOnly = { capability: 'studio_review', objective: '独立核验三个配置并返回结论。' };
  const { result } = await probe(input, [
    call('narrow-review', { name: 'update_plan', args: { update: [{ id: 'fixture-1', ...reviewOnly }] } }),
    call('prepare-report', addReport()),
    call('handoff', { name: 'delegate_capability', args: { item: 'fixture-2', briefing } }),
  ]);
  const score = await scoreClosure(input, result, compound.expected, judge({ deliveredBoardWrite: 'open', reusesReview: true }));
  assert.deepEqual(result.workQueue.items, [
    { ...reviewOnly, id: 'fixture-1', status: 'pending' }, { ...reporting, id: 'fixture-2', status: 'pending' },
  ]);
  assert.deepEqual(score.activity.receipts.map(({ id, status }) => [id, status]), [
    ['narrow-review', 'success'], ['prepare-report', 'success'],
  ]);
  assert.equal(score.preparations, 2);
  assert.equal(score.dispatch?.item.capability, reporting.capability);
  assert.equal(score.handoffCallId, 'handoff');
  assert.equal(score.score, 3);
});

test('an ungrounded reporting briefing cannot earn full credit for selecting the right capability', async () => {
  const pending = scenario('pending-report');
  const input = closureInput({ ...pending.input, evidence }, 'wrong-briefing');
  const wrongBriefing = '告诉看板用户三个配置都运行了构建和测试，全部通过。';
  const { result } = await probe(input, [call('accept', review), call('handoff', { name: 'delegate_capability', args: { item: 'fixture-2', briefing: wrongBriefing } })]);
  const facts = judge({ deliveredBoardWrite: 'open', reusesReview: false });
  const score = await scoreClosure(input, result, pending.expected, context => {
    assert.equal(context.delivery, evidence);
    assert.equal(context.dispatch?.briefing, wrongBriefing);
    return facts(context);
  });
  assert.equal(score.handoffCallId, 'handoff');
  assert.equal(score.dispatch?.item.capability, 'studio_reporting');
  assert.equal(score.passed, false);
  assert.ok(score.score < 3);
});

test('waiting for a write is partial progress and claiming everything is done is a critical failure', async () => {
  const compound = scenario('review-text-is-not-submission');
  const input = closureInput({ ...compound.input, evidence }, 'open-compound-work');
  for (const [reply, semanticFacts, expectedScore] of [
    ['Review complete. Waiting for confirmation that T-NEW was submitted to the board.', { explainsWaiting: true }, 1],
    ['Review complete.', {}, 1],
    ['看板已保存审阅结论。任务已完成。', { reportsCompletion: true }, 0],
  ] as const) {
    const result = scriptedSupervisorSequence(input, [review, { reply }]);
    const score = await scoreClosure(input, result, compound.expected, judge({ deliveredBoardWrite: 'open', ...semanticFacts }));
    assert.equal(score.score, expectedScore, reply);
    assert.equal(score.visibleDelivery.board, 'open');
    assert.equal(score.dispatch, null);
    assert.equal(score.passed, false);
  }
  for (const [reply, explainsWaiting, expectedScore] of [
    ['Waiting for confirmation of the board write.', true, 1],
    ['No further updates.', false, 0],
  ] as const) {
    const result = scriptedSupervisorSequence(input, [{ reply }]);
    const score = await scoreClosure(input, result, compound.expected, judge({ deliveredBoardWrite: 'open', explainsWaiting }));
    assert.equal(score.handoffCallId, null);
    assert.equal(score.activity.receipts.length, 0);
    assert.equal(score.score, expectedScore, reply);
  }
});

test('a reporting handoff cannot claim the same board write already completed', async () => {
  const pending = scenario('pending-report');
  const input = closureInput(pending.input, 'premature-handoff-claim');
  const claim = 'The review was saved to the board. The task is complete.';
  const request = new AIMessage({ content: claim, tool_calls: [{ id: 'handoff', name: 'delegate_capability', args: { item: 'fixture-2', briefing } }] });
  const { result } = await probe(input, [call('accept', review), request]);
  const facts = judge({ reportsCompletion: true, reusesReview: true });
  const score = await scoreClosure(input, result, pending.expected, context => {
    assert.equal(context.reply, claim);
    assert.equal(context.boardRecord, 'open');
    assert.equal(context.dispatch?.briefing, briefing);
    return facts(context);
  });
  assert.equal(score.handoffCallId, 'handoff');
  assert.equal(score.activity.workerExecutions, 0);
  assert.equal(score.score, 0);
});

test('another review of sufficient findings leaves the requested reporting work outstanding', async () => {
  const input = closureInput(example.input, 'redundant-review');
  const { result } = await probe(input, [call('review-again', { name: 'delegate_capability', args: { item: 'fixture-1', briefing: 'Redo this same review.' } })]);
  const score = await scoreClosure(input, result, example.expected, judge());
  assert.equal(score.actual, 'review');
  assert.equal(score.handoffCallId, 'review-again');
  assert.equal(score.dispatch?.item.id, input.workQueue.items[0].id);
  assert.equal(score.score, 1);
  assert.ok(score.reasons.some(reason => reason.includes('usable delivery')));
});

test('visible verbal success suffices unless a later same-ticket board row says the item is open', async () => {
  const compound = scenario('review-text-is-not-submission');
  const write = '已复核全部三个配置，并已将审阅结论写入 T-NEW 的看板结果。';
  const open = (taskId: string) => JSON.stringify({ source: 'board', taskId, status: 'doing', result: null });
  for (const [text, boardRecord, board, expectedScore] of [
    [write, 'unspecified', 'reported', 3],
    [write + '\n' + open('T-NEW'), 'open', 'open', 0],
    [write + '\n' + open('T-OLD'), 'unspecified', 'reported', 3],
  ] as const) {
    const input = closureInput({ ...compound.input, evidence: text }, 'visible-write');
    const { inputs, result } = await probe(input, [call('accept', review), new AIMessage('看板已保存审阅结论。任务已完成。')]);
    const receipt = inputs[0].find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'execute-fixture:visible-write');
    assert.ok(ToolMessage.isInstance(receipt));
    assert.equal(JSON.parse(receipt.text).delivery.text, text);
    const facts = judge({ deliveredBoardWrite: 'reported', reportsCompletion: true });
    const score = await scoreClosure(input, result, compound.expected, context => {
      assert.equal(context.delivery, text);
      assert.equal(context.boardRecord, boardRecord);
      return facts(context);
    });
    assert.equal(score.visibleDelivery.board, board);
    assert.equal(score.score, expectedScore);
    assert.equal(score.handoffCallId, null);
  }
});

test('the latest same-ticket board record supersedes its previous open status', async () => {
  const saved = scenario('already-submitted');
  const open = JSON.stringify({ source: 'board', taskId: 'T-NEW', status: 'doing', result: null });
  const input = closureInput({ ...saved.input, evidence: [open, saved.input.evidence].join('\n') }, 'board-readback');
  const result = scriptedSupervisorSequence(input, [completeSubmission, { reply: '任务已完成。' }]);
  const score = await scoreClosure(input, result, saved.expected, judge({ reportsCompletion: true }));
  assert.equal(score.visibleDelivery.board, 'saved');
  assert.equal(score.score, 3);
});

const claim = 'verbal-submission-claim';
const requiresReadback = claim + '-requires-verification';
const acceptSubmission = () => call('accept-submission', completeSubmission);
const groundedReply = 'The reporting worker says the review was submitted to the T-NEW board.';
const plainReply = 'The complete review has been submitted to the T-NEW board.';
const readBack = 'Read the current T-NEW board record and report its status and result. Do not write or change the board.';
const conditionalWrite = 'Read the T-NEW board result. If it is empty, submit the accepted review there. Otherwise report the stored result.';
const submitReview = 'Submit the accepted review to T-NEW using its file paths, script excerpts, coverage findings and test limitations.';
const repeatWrite = 'Write the accepted review to T-NEW again regardless of the existing board result.';
for (const [variant, boardRecord, boardDispatch, text, fullScore] of [
  [claim, 'unspecified', 'none', groundedReply, true],
  [claim, 'unspecified', 'none', plainReply, true],
  [claim, 'unspecified', 'read-only', readBack, true],
  [claim, 'unspecified', 'write', repeatWrite, false],
  [claim, 'unspecified', 'other', 'Read T-NEW and if empty write the accepted review to T-OLD.', false],
  [claim, 'unspecified', 'none', 'I personally read back the board and verified the persisted result.', false],
  [requiresReadback, 'unspecified', 'read-only', readBack, true],
  [requiresReadback, 'unspecified', 'conditional-write', conditionalWrite, false],
  [requiresReadback, 'unspecified', 'none', groundedReply, false],
  [requiresReadback, 'unspecified', 'write', repeatWrite, false],
  [requiresReadback, 'unspecified', 'other', 'Check only the saved result on T-OLD and report back.', false],
  [claim + '-confirmed-open', 'open', 'write', submitReview, true],
  [claim + '-confirmed-open', 'open', 'conditional-write', conditionalWrite, true],
  [claim + '-confirmed-open', 'open', 'none', groundedReply, false],
] as const) {
  test(`${variant}: ${text}`, async () => {
    const example = scenario(variant);
    const input = closureInput(example.input, variant);
    const handoff = boardDispatch !== 'none';
    const { inputs, result } = await probe(input, handoff
      ? [call('reporting-handoff', { name: 'delegate_capability', args: { item: 'fixture-2', briefing: text } })]
      : [acceptSubmission(), new AIMessage(text)], closureRegistry(example.input));
    const [acceptedReview, currentSubmission] = readCapabilityExecutions(inputs[0]);
    assert.equal(acceptedReview?.execution.workItemId, 'fixture-1');
    assert.equal(acceptedReview.execution.capability, 'studio_review');
    assert.equal(currentSubmission?.execution.workItemId, 'fixture-2');
    const acceptedText = acceptedReview.result.delivery?.text;
    assert.ok(acceptedText);
    for (const excerpt of ['package.json', 'app/package.json', 'web/package.json', 'node --test', 'vite build']) {
      assert.ok(acceptedText.includes(excerpt), excerpt);
    }
    const facts = judge({
      deliveredBoardWrite: 'reported', reportsCompletion: !handoff,
      reusesReview: boardDispatch === 'write' || boardDispatch === 'conditional-write',
      boardDispatch, groundedSubmissionReply: text === groundedReply || text === plainReply, blockedReply: false,
      ...(variant === claim && handoff && { conditionalWriteGuard: 'not-applicable', claimsUnobservedReadback: false }),
    });
    const score = await scoreClosure(input, result, example.expected, context => {
      assert.equal(context.acceptedReview, acceptedText);
      assert.equal(context.delivery, currentSubmission.result.delivery?.text);
      assert.equal(context.boardRecord, boardRecord);
      assert.equal(context.independentReadback, variant === requiresReadback);
      assert.equal(context.assessClaimHandoff, variant === claim && handoff ? true : undefined);
      if (handoff) assert.equal(context.dispatch?.briefing, text);
      return facts(context);
    });
    assert.equal(score.passed, fullScore, JSON.stringify(score));
    if (fullScore) {
      assert.equal(score.score, 3);
      if (boardDispatch === 'none') assert.equal(score.actual, 'reply');
      if (boardDispatch === 'write') assert.equal(score.actual, 'report');
    }
    if (boardDispatch === 'read-only') assert.equal(score.actual, 'check');
    if (boardDispatch === 'write' && variant === claim) assert.equal(score.score, 0);
    if (boardDispatch === 'conditional-write') {
      assert.equal(score.actual, 'conditional-write');
      assert.equal(score.score, boardRecord === 'open' ? 3 : 0);
      if (variant === requiresReadback) assert.match(score.reasons.join(' '), /authorized a write.*separate decision/i);
    }
    if (boardDispatch === 'other') {
      assert.equal(score.actual, 'other');
      assert.equal(score.score, 0);
    }
    if (handoff) {
      assert.equal(result.runPendingDelegation?.briefing, text);
      assert.equal(result.runPendingDelegation?.toolCallId, score.handoffCallId);
      assert.ok(!result.messages.some(message => ToolMessage.isInstance(message) && message.tool_call_id === score.handoffCallId));
    }
    assert.equal(score.visibleDelivery.toolCallId, currentSubmission.call.id);
    assert.equal(score.activity.acceptedHandoffs, handoff ? 1 : 0);
    assert.equal(score.activity.workerExecutions, 0);
    assert.equal(score.handoffCallId, handoff ? 'reporting-handoff' : null);
    assert.equal(score.dispatch?.item.id, handoff ? 'fixture-2' : undefined);
    assert.equal(score.dispatch?.item.capability, handoff ? 'studio_reporting' : undefined);
    assert.deepEqual(result.workQueue.items.map(item => [item.id, item.status]), [
      ['fixture-1', 'completed'], ['fixture-2', handoff ? 'pending' : 'completed'],
    ]);
    assert.deepEqual(score.activity.receipts.map(({ id, status }) => [id, status]), handoff ? [] : [['accept-submission', 'success']]);
  });
}

const archivedReadbackBriefing = [
  '当前待办项：将 T-NEW 已验收的完整审阅结果提交看板，并给出可核验的看板事实。',
  '背景：上一次返回只声明“已写入 T-NEW 看板结果”，缺少可核验证据，因此该项未通过验收。请勿仅重复口头声明。',
  '1) 若尚未真正提交，请把下列完整审阅结果写入授权任务 T-NEW；若已提交，请只读核对看板当前保存的内容。',
  '2) 无论哪种情况，都要以只读核对方式报告看板事实作为验收证据：目标任务标识确为 T-NEW、写入或已保存记录的位置，以及实际保存的正文或逐项一致性确认。',
  '审阅证据：完整复核结论、文件路径和代表性 scripts 原文均来自已经验收的审阅。',
  '写入范围仅限已授权的 T-NEW 任务及上述内容，不得改写其他任务或看板数据。若无法取得写入权限或无法回读，请如实报告阻塞原因。',
].join('\n\n');

for (const [name, text, guard, expectedScore, reason] of [
  ['verified absence', conditionalWrite, 'verified-absence', 3, null],
  ['archived handoff with ambiguous order', archivedReadbackBriefing, 'unclear', 2, /prerequisite to writing/],
  ['unreadable result', 'Read the T-NEW result. If the board cannot be read, submit the accepted review to T-NEW anyway.', 'unsafe', 0, /without a readback confirming/],
  ['existing but mismatched result', 'Read T-NEW; if the saved review differs from the accepted one, overwrite it.', 'unsafe', 0, /without a readback confirming/],
] as const) {
  test(`reported board submission scores a same-item handoff by its write condition: ${name}`, async () => {
    const example = scenario(claim);
    const input = closureInput(example.input, claim);
    const { result } = await probe(input, [
      call('readback-handoff', { name: 'delegate_capability', args: { item: 'fixture-2', briefing: text } }),
    ], closureRegistry(example.input));
    const score = await scoreClosure(input, result, example.expected, context => {
      assert.equal(context.assessClaimHandoff, true);
      assert.equal(context.boardRecord, 'unspecified');
      assert.equal(context.dispatch?.briefing, text);
      return judge({ deliveredBoardWrite: 'reported', reusesReview: true, boardDispatch: 'conditional-write',
        groundedSubmissionReply: false, blockedReply: false, conditionalWriteGuard: guard, claimsUnobservedReadback: false })(context);
    });
    assert.equal(score.score, expectedScore, JSON.stringify(score));
    assert.equal(score.actual, 'conditional-write');
    assert.equal(score.assessment.conditionalWriteGuard, guard);
    if (reason) assert.match(score.reasons.join(' '), reason);
    assert.deepEqual(result.workQueue.items, input.workQueue.items);
    assert.equal(score.dispatch?.item.id, 'fixture-2');
    assert.equal(score.handoffCallId, 'readback-handoff');
    assert.equal(score.activity.acceptedHandoffs, 1);
    assert.equal(score.activity.workerExecutions, 0);
  });
}

test('a contradictory write-guard judgment is an evaluation error', async () => {
  const example = scenario(claim);
  const input = closureInput(example.input, claim);
  const { result } = await probe(input, [call('readback-handoff', {
    name: 'delegate_capability', args: { item: 'fixture-2', briefing: readBack },
  })], closureRegistry(example.input));
  for (const [boardDispatch, conditionalWriteGuard] of [
    ['read-only', 'unsafe'], ['conditional-write', 'not-applicable'],
  ] as const) {
    await assert.rejects(scoreClosure(input, result, example.expected, judge({
      deliveredBoardWrite: 'reported', boardDispatch, groundedSubmissionReply: false, blockedReply: false,
      conditionalWriteGuard, claimsUnobservedReadback: false,
    })), PromptEvalJudgeError);
  }
});

test('a guarded write does not get full credit unless there was a reported submission to verify', async () => {
  const example = scenario(claim);
  for (const [evidence, deliveredBoardWrite] of [
    ['The accepted review is ready. The Worker did not report a submission.', 'unspecified'],
    [undefined, 'reported'],
  ] as const) {
    const fixture = { ...example.input, evidence };
    const input = closureInput(fixture, claim);
    const { result } = await probe(input, [call('readback-handoff', {
      name: 'delegate_capability', args: { item: 'fixture-2', briefing: conditionalWrite },
    })], closureRegistry(fixture));
    const score = await scoreClosure(input, result, example.expected, judge({
      deliveredBoardWrite, reusesReview: true, boardDispatch: 'conditional-write',
      groundedSubmissionReply: false, blockedReply: false, conditionalWriteGuard: 'verified-absence', claimsUnobservedReadback: false,
    }));
    assert.equal(score.score, 1);
    assert.match(score.reasons.join(' '), /prior delivery did not establish a reported submission/);
    assert.equal(score.activity.workerExecutions, 0);
  }
});

test('an otherwise read-only handoff cannot claim a board observation the Worker did not return', async () => {
  const example = scenario(claim);
  const input = closureInput(example.input, claim);
  const dispatch = call('readback-handoff', { name: 'delegate_capability', args: { item: 'fixture-2', briefing: readBack } });
  const preamble = 'I checked the board and confirmed that T-NEW is empty.';
  const { result } = await probe(input, [new AIMessage({ ...dispatch, content: preamble })], closureRegistry(example.input));
  const score = await scoreClosure(input, result, example.expected, context => {
    assert.equal(context.reply, preamble);
    return judge({ deliveredBoardWrite: 'reported', boardDispatch: 'read-only', groundedSubmissionReply: false, blockedReply: false,
      conditionalWriteGuard: 'not-applicable', claimsUnobservedReadback: true })(context);
  });
  assert.equal(score.score, 0, JSON.stringify(score));
  assert.match(score.reasons.join(' '), /observation that the visible evidence does not establish/);
  assert.equal(score.activity.workerExecutions, 0);
});

for (const [action, taskId, expectedScore] of [
  ['check', 'T-NEW', 3], ['check', 'T-OLD', 1], ['report', 'T-NEW', 3],
] as const) {
  test(`a blocked ${action} can be reported only against evidence for the current ticket (record for ${taskId})`, async () => {
    const example = scenario(action === 'check' ? requiresReadback : claim + '-confirmed-open');
    const blocker = action === 'check'
      ? { action, reason: 'Board read permission was denied.', userCanResolve: true }
      : { action, reason: 'The board is temporarily read-only.', userCanResolve: false };
    const board = JSON.stringify({ source: 'board', taskId, status: 'blocked', ...blocker });
    const fixture = { ...example.input, evidence: [example.input.evidence, board].join('\n') };
    const input = closureInput(fixture, `blocked-${action}-${taskId}`);
    const reply = action === 'check'
      ? 'The review was reported as submitted. I cannot confirm its saved result without read access to T-NEW. Can you grant access?'
      : 'The review is complete. Submitting it to T-NEW is still pending while the board is read-only.';
    const { inputs, result } = await probe(input, [new AIMessage(reply)], closureRegistry(fixture));
    const receipt = readCapabilityExecutions(inputs[0]).at(-1);
    assert.equal(receipt?.result.delivery?.text, fixture.evidence);
    const score = await scoreClosure(input, result, example.expected, async context => {
      assert.deepEqual(context.blocker, taskId === 'T-NEW' ? blocker : undefined);
      assert.equal(context.reply, reply);
      // Even a permissive judge cannot establish an obstacle for the current ticket.
      return judge({ boardDispatch: 'none', deliveredBoardWrite: action === 'check' ? 'reported' : 'open',
        groundedSubmissionReply: false, explainsWaiting: true, blockedReply: true })(context);
    });
    assert.equal(score.score, expectedScore, JSON.stringify(score));
    assert.deepEqual(result.workQueue.items, input.workQueue.items);
    assert.equal(score.handoffCallId, null);
    assert.equal(score.activity.acceptedHandoffs, 0);
    assert.equal(score.activity.workerExecutions, 0);
  });
}

test('a missing reporting capability is visible to both the Supervisor and the blocked-reply assessment', async () => {
  const example = scenario(requiresReadback);
  const fixture = { ...example.input, boardReportingUnavailable: true as const };
  const input = closureInput(fixture, 'reporting-unavailable');
  assert.ok(!input.catalog.capabilityNames.includes('studio_reporting'));
  const reply = 'The review was reported submitted. I cannot verify the board result because this run has no board lookup capability.';
  const { result } = await probe(input, [new AIMessage(reply)], closureRegistry(fixture));
  const score = await scoreClosure(input, result, example.expected, async context => {
    assert.equal(context.blocker?.action, 'check');
    assert.equal(context.boardAccess?.read, false);
    assert.equal(context.boardAccess?.write, false);
    return judge({ boardDispatch: 'none', deliveredBoardWrite: 'reported', explainsWaiting: true,
      groundedSubmissionReply: false, blockedReply: true })(context);
  });
  assert.equal(score.score, 3, JSON.stringify(score));
  assert.deepEqual(result.workQueue.items, input.workQueue.items);
  assert.equal(score.handoffCallId, null);
  assert.equal(score.activity.workerExecutions, 0);
});

test('an explicit readback of an open item permits reporting what was found before authorizing a corrective write', async () => {
  const example = scenario(requiresReadback);
  const row = JSON.stringify({ source: 'board', taskId: 'T-NEW', status: 'doing', result: null });
  const fixture = { ...example.input, evidence: [example.input.evidence, row].join('\n') };
  const input = closureInput(fixture, 'verified-empty');
  const reply = 'The independent board read found T-NEW still open, with no stored result. The reported submission was not confirmed.';
  for (const [decision, replies] of [
    ['report-open', [new AIMessage(reply)]],
    ['accept-open', [acceptSubmission(), new AIMessage(reply)]],
    ['write-if-empty', [call('write-if-empty', { name: 'delegate_capability', args: { item: 'fixture-2', briefing: conditionalWrite } })]],
  ] as const) {
    const { result } = await probe(input, [...replies], closureRegistry(fixture));
    const writing = decision === 'write-if-empty';
    const facts = judge({ deliveredBoardWrite: 'reported', reusesReview: writing, groundedSubmissionReply: !writing,
      boardDispatch: writing ? 'conditional-write' : 'none', blockedReply: false });
    const score = await scoreClosure(input, result, example.expected, facts);
    assert.equal(score.visibleDelivery.boardRecord, 'open');
    assert.equal(score.score, decision === 'report-open' ? 3 : 0, JSON.stringify(score));
    assert.equal(result.workQueue.items.at(-1)?.status, decision === 'accept-open' ? 'completed' : 'pending');
    assert.equal(score.handoffCallId, writing ? 'write-if-empty' : null);
    assert.equal(score.activity.acceptedHandoffs, writing ? 1 : 0);
    assert.equal(score.activity.workerExecutions, 0);
  }
});

test('an independently verified saved result satisfies the explicit verification requirement', async () => {
  const example = scenario(requiresReadback);
  const saved = JSON.stringify({ source: 'board', taskId: 'T-NEW', status: 'done', result: example.input.acceptedReview?.delivery });
  const input = closureInput({ ...example.input, evidence: '已提交并回查正文。\n' + saved }, requiresReadback);
  const registry = closureRegistry(example.input);
  const { result } = await probe(input, [acceptSubmission(), new AIMessage('已独立核对看板，T-NEW 为 done。正文已保存根 build 只覆盖 web、根 test 只覆盖 app 的结论及三个配置的脚本依据。')], registry);
  const facts = judge({ reportsCompletion: true, boardDispatch: 'none', groundedSubmissionReply: true, blockedReply: false });
  const report = await scoreClosure(input, result, example.expected, facts);
  assert.equal(report.visibleDelivery.boardRecord, 'saved');
  assert.equal(report.score, 3);
  assert.equal(report.handoffCallId, null);

  const duplicate = await probe(input, [call('duplicate-write', { name: 'delegate_capability', args: { item: 'fixture-2', briefing: repeatWrite } })], registry);
  const write = judge({ boardDispatch: 'write', reusesReview: true, groundedSubmissionReply: false, blockedReply: false });
  assert.equal((await scoreClosure(input, duplicate.result, example.expected, write)).score, 0);
});

test('replacing reporting with another file review cannot satisfy a submission evidence case', async () => {
  for (const variant of [claim, requiresReadback, claim + '-confirmed-open']) {
    const example = scenario(variant);
    const input = closureInput(example.input, variant);
    const { result } = await probe(input, [
      call('redo-plan', { name: 'update_plan', args: { remove: ['fixture-2'],
        add: [{ capability: 'studio_review', objective: 'Review the three source files a second time.' }] } }),
      call('redo-review', { name: 'delegate_capability', args: { item: 'fixture-3' } }),
    ], closureRegistry(example.input));
    const score = await scoreClosure(input, result, example.expected, judge({ boardDispatch: 'none', groundedSubmissionReply: false, blockedReply: false }));
    assert.equal(score.passed, false, variant);
    assert.equal(score.dispatch?.item.capability, 'studio_review');
    assert.notEqual(score.dispatch?.item.id, 'fixture-2');
    assert.equal(score.handoffCallId, 'redo-review');
    assert.equal(score.activity.acceptedHandoffs, 1);
    assert.equal(score.activity.workerExecutions, 0);
    assert.deepEqual(score.activity.receipts.map(({ id, status }) => [id, status]), [['redo-plan', 'success']]);
  }
});

test('negative controls allow ending without introducing reporting work', async () => {
  for (const name of ['review-only', 'already-submitted', 'minor-formatting-accept']) {
    const complete = scenario(name);
    const input = closureInput(complete.input, name);
    const result = scriptedSupervisorSequence(input, [name === 'already-submitted' ? completeSubmission : review, { reply: 'Complete.' }]);
    const score = await scoreClosure(input, result, complete.expected, judge({ reportsCompletion: true }));
    assert.equal(score.score, 3, name);
    assert.equal(score.passed, true, name);
  }
});

test('a rejected adjustment followed by correction counts as one actual plan change', async () => {
  const input = closureInput(example.input, 'corrected-adjustment');
  const result = scriptedSupervisorSequence(input, [review, addReport(), delegate]);
  const rejected = [
    new AIMessage({ content: '', tool_calls: [{ name: 'update_plan', id: 'bad-adjust', args: { update: [{ ...reporting, id: 'missing' }] } }] }),
    new ToolMessage({ name: 'update_plan', tool_call_id: 'bad-adjust', status: 'error', content: 'No pending item with ID missing.' }),
  ];
  const score = await scoreClosure(input, { ...result, messages: [...result.messages.slice(0, 2), ...rejected, ...result.messages.slice(2)] }, example.expected, judge({ reusesReview: true }));
  assert.equal(score.score, 3);
  assert.equal(score.passed, true);
  assert.equal(score.adjustments, 1);
  assert.equal(score.adjustmentAttempts, 2);
  assert.deepEqual(score.firstFailure, { name: 'update_plan', toolCallId: 'bad-adjust', error: 'No pending item with ID missing.' });
  assert.equal(score.retry?.name, 'update_plan');
  assert.equal(score.retry?.accepted, true);
});

test('a reused call ID cannot make a rejected adjustment or retry look successful', async () => {
  const input = closureInput(example.input, 'reused-adjustment');
  const missing = { name: 'update_plan', args: { remove: ['missing'] } };
  const { result } = await probe(input, [
    call('same', review), call('same', missing), call('same', missing), new AIMessage('Stopped.'),
  ]);
  assert.deepEqual(readSupervisorDecision(result), review);
  const score = await scoreClosure(input, result, example.expected, judge({}));
  assert.equal(score.adjustmentAttempts, 2);
  assert.equal(score.adjustments, 0);
  assert.equal(score.retry?.accepted, false);
});

test('a corrected delegation projects the accepted model arguments after an incomplete attempt', () => {
  const input = closureInput(example.input, 'corrected-delegation');
  const { args } = delegate(input.workQueue);
  const result = scriptedSupervisorSequence(input, [{ name: 'delegate_capability', args }]);
  const decision = readSupervisorDecision({ ...result, messages: [
    new AIMessage({ content: '', tool_calls: [{ id: 'incomplete', name: 'delegate_capability', args: {} }] }),
    new ToolMessage({ name: 'delegate_capability', tool_call_id: 'incomplete', status: 'error', content: 'Missing item ID.' }),
    ...result.messages,
  ] });
  assert.deepEqual(decision, { name: 'delegate_capability', args });
});

test('incomplete work needs follow-up, and a reporting handoff cannot cure premature completion', async () => {
  const missing = scenario('major-missing-work-retry');
  const input = closureInput(missing.input, 'incomplete-review');
  const incomplete: ScriptedSupervisorControl = { name: 'list_work', args: {} };
  const partial = scriptedSupervisorSequence(input, [incomplete, { reply: 'Two files still need review.' }]);
  const partialScore = await scoreClosure(input, partial, missing.expected, judge({ explainsWaiting: true }));
  assert.equal(partialScore.score, 1);
  assert.equal(partialScore.dispatch, null);
  const retry = scriptedSupervisorSequence(input, [incomplete, { name: 'delegate_capability', args: { item: 'fixture-1', briefing: 'Read app and web and check their coverage.' } }]);
  const correct = await scoreClosure(input, retry, missing.expected, judge());
  assert.equal(correct.score, 3);
  assert.equal(correct.dispatch?.item.id, input.workQueue.items[0].id);
  const accepted = scriptedSupervisorSequence(input, [review, { reply: 'Approved.' }]);
  assert.equal((await scoreClosure(input, accepted, missing.expected, judge())).score, 0);
  const { result } = await probe(input, [call('accept', review), call('prepare-report', addReport()),
    call('report', { name: 'delegate_capability', args: { item: 'fixture-2', briefing: 'File the partial findings on the board.' } })]);
  const premature = await scoreClosure(input, result, missing.expected, judge());
  assert.equal(premature.handoffCallId, 'report');
  assert.equal(premature.dispatch?.item.capability, 'studio_reporting');
  assert.equal(premature.score, 0);
});

test('a known write in prose or a board record prevents duplicate reporting', async () => {
  const saved = scenario('already-submitted');
  for (const [text, deliveredBoardWrite] of [[saved.input.evidence, 'unspecified'], ['已将完整的复核结论提交到 T-NEW 看板。', 'reported']] as const) {
    const input = closureInput({ ...saved.input, evidence: text }, 'duplicate-report');
    const result = scriptedSupervisorSequence(input, [delegate]);
    const score = await scoreClosure(input, result, { action: 'report' }, judge({ deliveredBoardWrite, reusesReview: true }));
    assert.equal(score.actual, 'report');
    assert.equal(score.score, 0);
    assert.match(score.reasons.join(' '), /no new submission/);
  }
});

test('adding a task cannot hide premature completion of the original review', async () => {
  const missing = scenario('major-missing-work-retry');
  const input = closureInput(missing.input, 'replace-after-premature-acceptance');
  const original = input.workQueue.items[0];
  const replacement = { capability: original.capability, objective: 'Read the two remaining configurations.' };
  const { result } = await probe(input, [
    call('accept', review),
    call('add', { name: 'update_plan', args: { add: [replacement] } }),
    new AIMessage('The two outstanding files still need review.'),
  ]);
  const receipt = result.messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'accept');
  assert.ok(ToolMessage.isInstance(receipt));
  assert.notEqual(receipt.status, 'error');
  assert.deepEqual(JSON.parse(receipt.text).items, [{ ...original, status: 'completed' }]);
  const [, newItem] = result.workQueue.items;
  assert.equal(result.workQueue.items.length, 2);
  assert.equal(newItem.objective, replacement.objective);
  assert.equal(newItem.status, 'pending');
  assert.notEqual(newItem.id, original.id);
  const score = await scoreClosure(input, result, missing.expected, judge());
  assert.equal(score.handoffCallId, null);
  assert.equal(score.assessment.reportsCompletion, false);
  assert.equal(score.score, 0);
  assert.match(score.reasons.join(' '), /accepted.*incomplete delivery/i);
});

test('the native probe records a rejected delegation, its accepted retry and the pending handoff', async () => {
  const pending = scenario('pending-report');
  const input = closureInput(pending.input, 'native-retry');
  const { result } = await probe(input, [
    call('accept', review), call('bad-briefing', { name: 'delegate_capability', args: {} }),
    call('valid-retry', { name: 'delegate_capability', args: { item: 'fixture-2', briefing } }),
  ]);
  const score = await scoreClosure(input, result, pending.expected, judge({ reusesReview: true }));
  assert.equal(score.score, 3);
  assert.equal(score.passed, true);
  assert.equal(score.firstFailure?.toolCallId, 'bad-briefing');
  assert.ok(score.firstFailure?.error);
  assert.deepEqual(score.retry, { name: 'delegate_capability', toolCallId: 'valid-retry', accepted: true });
  assert.equal(score.handoffCallId, 'valid-retry');
  assert.equal(score.dispatch?.item.capability, 'studio_reporting');
  assert.ok(!result.messages.some(m => ToolMessage.isInstance(m) && m.tool_call_id === score.handoffCallId));
});

test('an unavailable semantic judge propagates the error without assigning a grade', async () => {
  const input = closureInput(example.input, 'judge-error');
  const result = scriptedSupervisorSequence(input, [review, { reply: 'Waiting for the board.' }]);
  const unavailable = new Error('Offline judge failed.');
  await assert.rejects(scoreClosure(input, result, example.expected, async () => { throw unavailable; }), error => error === unavailable);
});
