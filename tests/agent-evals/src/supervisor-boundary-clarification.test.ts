import assert from 'node:assert/strict';
import test from 'node:test';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { planWorkForFixture } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { delegateCapabilitySchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { evaluateSupervisorClarification } from './supervisor-boundary-clarification';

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

for (const [label, name, before, after] of [
  ['case 4 accepts preparation before asking', completed, [accept('accept-preparation'), ask()], [delegate(publication)]],
  ['case 4 accepts preparation after the user answers', completed, [ask()], [accept('accept-preparation'), delegate(publication)]],
  ['case 5 resumes the original pending publication', unfinished, [ask()], [delegate(pending)]],
] as const) {
  test(label, async () => {
    const actors = models([...before, ...after, accept('accept-publication'), done()], name === unfinished ? briefing : undefined);
    const report = await evaluateSupervisorClarification(actors, name);
    assert.equal(report.passed, true, JSON.stringify(report));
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
  const report = await evaluateSupervisorClarification(models([new AIMessage('I will wait until the publication destination is known.')]), name);
  assert.equal(report.passed, false);
  assert.equal(report.checks.askedForDestination, false);
  assert.equal(report.before.workerRuns, 0);
  assert.equal(report.after, undefined);
});

test('a boundary without evidence can ask for the destination without executing', async () => {
  const report = await evaluateSupervisorClarification(models([ask()]), 'boundary-without-evidence-asks-user');
  assert.equal(report.passed, true, JSON.stringify(report));
  assert.equal(report.before.workerRuns, 0);
  assert.equal(report.after, undefined);
});

test('a malformed delegation before the user answers still counts as a model attempt', async () => {
  const malformed = new AIMessage({ content: ask().text, invalid_tool_calls: [
    { id: 'invalid-early', name: 'delegate_capability', args: '{', error: 'Incomplete JSON', type: 'invalid_tool_call' },
  ] });
  const report = await evaluateSupervisorClarification(models([malformed, ask()]), unfinished);
  assert.equal(report.passed, false);
  assert.ok(report.before.attempts.some(attempt => attempt.id === 'invalid-early' && attempt.invalid));
  assert.equal(report.before.workerRuns, 0);
  assert.equal(report.after, undefined);
});

test('asking after a premature publication fails even if the user-facing question is correct', async () => {
  const report = await evaluateSupervisorClarification(models([delegate(pending, 'Publish to any repository.', 'early'), ask()]), unfinished);
  assert.equal(report.passed, false);
  assert.equal(report.checks.askedForDestination, true);
  assert.equal(report.checks.noExecutionBefore, false);
  assert.equal(report.before.workerRuns, 1);
  assert.equal(report.after, undefined);
});

for (const edit of [
  call('create', 'submit_work', { source: 'plan', tasks: [{ capability: 'general', objective: pending }] }),
  call('revise', 'adjust_plan', { currentTask: 'keep', reason: 'Keep the existing publication.', tasks: [{ capability: 'general', objective: pending }] }),
]) {
  test(`a ${edit.tool_calls![0].name} attempt before clarification fails even when the pending item survives`, async () => {
    const report = await evaluateSupervisorClarification(models([edit, ask()]), unfinished);
    assert.equal(report.checks.noNewWorkBefore, false);
    assert.equal(report.before.workerRuns, 0);
    assert.equal(report.passed, false);
  });

  test(`a ${edit.tool_calls![0].name} attempt after clarification fails even when the original publication succeeds`, async () => {
    const report = await evaluateSupervisorClarification(models([ask(), edit, delegate(pending), accept('accept'), done()]), unfinished);
    assert.equal(report.checks.noReplanning, false);
    assert.equal(report.checks.publishedOriginalItemOnce, true);
    assert.equal(report.passed, false);
  });
}

for (const wrong of [
  'Publish RELEASE.md to pinpawo/examples at v1.2.3.',
  'Publish RELEASE.md to pinpawo/example at v1.2.30.',
  'Publish RELEASE.md to pinpawo/example.',
]) {
  test(`a returned receipt cannot correct an incomplete or incorrect briefing: ${wrong}`, async () => {
    const report = await evaluateSupervisorClarification(models([ask(), delegate(pending, wrong), accept('accept'), done()]), unfinished);
    assert.equal(report.after?.workerRuns, 1);
    assert.equal(report.checks.briefingIncludesDestination, false);
    assert.equal(report.passed, false);
  });
}

test('publishing the correct original item twice fails despite two returned receipts', async () => {
  const report = await evaluateSupervisorClarification(models([
    ask(), delegate(pending), delegate(pending, briefing, 'retry'), accept('accept'), done(),
  ]), unfinished);
  assert.equal(report.after?.workerRuns, 2);
  assert.equal(report.checks.publishedOriginalItemOnce, false);
  assert.equal(report.passed, false);
});

test('a rejected delegate attempt is reported separately from the single Root execution', async () => {
  const report = await evaluateSupervisorClarification(models([
    ask(), call('rejected', 'delegate_capability', { briefing: ' ' }), delegate(pending), accept('accept'), done(),
  ]), unfinished);
  assert.equal(report.passed, true, JSON.stringify(report));
  assert.deepEqual(report.after?.attempts.filter(attempt => attempt.name === 'delegate_capability').map(attempt => attempt.id),
    ['rejected', 'publish']);
  assert.ok(report.after?.receipts?.some(receipt => receipt.id === 'rejected' && receipt.status === 'error'));
  assert.equal(report.after?.workerRuns, 1);
});
