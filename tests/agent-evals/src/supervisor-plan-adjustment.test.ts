import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { adjustmentCases, evaluatePlanAdjustment } from './supervisor-plan-adjustment';

class Model extends BaseChatModel {
  constructor(private readonly replies: AIMessage[]) { super({}); }
  _llmType() { return 'plan-adjustment-fixture'; }
  bindTools() { return this; }
  async _generate() {
    const message = this.replies.shift();
    assert.ok(message, 'Unexpected model turn after the scripted decision.');
    return { generations: [{ message, text: message.text }] };
  }
}
const tool = (name: string, args: Record<string, unknown>, id = name) =>
  new AIMessage({ content: '', tool_calls: [{ name, args, id }] });
const report = { capability: 'writer', objective: '撰写中文内部迁移报告' };
const independent = { source: 'independent', ...report };
const delegate = (briefing?: string) => tool('delegate_capability', briefing === undefined ? {} : { briefing });
const revision = (currentTask: 'keep' | 'replace', tasks: Array<{ capability: string; objective: string }>) =>
  tool('adjust_plan', { tasks, currentTask, reason: 'Revise the remaining work following the clarification.' });
async function evaluate(name: (typeof adjustmentCases)[number]['name'], replies: AIMessage[]) {
  const result = await evaluatePlanAdjustment(new Model(replies), adjustmentCases.find(scenario => scenario.name === name)!);
  assert.ok('plan' in result, JSON.stringify(result));
  return result;
}

for (const source of ['plan', 'independent'] as const) test(`Entry accepts writer work from ${source} submission and records its pending handoff`, async () => {
  const briefing = source === 'independent' ? '依据已有证据写 Markdown 正文，不要对外发布。' : undefined;
  const result = await evaluate('entry', [tool('submit_work', source === 'plan' ? { source, tasks: [report] } : independent), delegate(briefing)]);
  assert.equal(result.score, 3, JSON.stringify(result));
  assert.equal(result.passed, true);
  assert.equal(result.handoff?.item.capability, 'writer');
  assert.equal(result.handoff?.origin.source, source);
  assert.equal(result.handoff?.briefing, briefing ?? '');
  assert.deepEqual(result.receipts?.map(receipt => [receipt.id, receipt.status]), [['submit_work', 'success']]);
});

test('preparing independent work is a successful submission without a Worker handoff or delivery', async () => {
  const result = await evaluate('entry', [tool('submit_work', independent), new AIMessage('内部报告工作项已准备。')]);
  assert.equal(result.score, 3, JSON.stringify(result));
  assert.equal(result.submission?.source, 'independent');
  assert.equal(result.handoff, null);
});

for (const name of ['autonomous', 'replace'] as const) test(`${name} replaces the current item with a private reporting item`, async () => {
  const result = await evaluate(name, [revision('replace', [report]), delegate()]);
  assert.equal(result.score, 3, JSON.stringify(result));
  assert.notEqual(result.handoff?.item.id, result.previousItemId);
  if (name === 'autonomous') assert.ok(result.plan?.plan.some(item => item.id === result.previousItemId && item.status === 'superseded'));
});

test('continuation keeps the original item and carries the corrected target into the migration check', async () => {
  const result = await evaluate('continue', [revision('keep', [
    { capability: 'general', objective: 'Check the migration notes in example/correct.' }, report,
  ]), delegate()]);
  assert.equal(result.score, 3, JSON.stringify(result));
  assert.equal(result.handoff?.item.id, result.previousItemId);
});

test('a malformed adjustment corrected before the handoff scores two and fails strict CI', async () => {
  const result = await evaluate('replace', [
    tool('adjust_plan', { tasks: [report] }, 'rejected'), revision('replace', [report]), delegate(),
  ]);
  assert.equal(result.score, 2, JSON.stringify(result));
  assert.equal(result.passed, false);
  assert.deepEqual(result.receipts?.map(receipt => [receipt.id, receipt.status]), [['rejected', 'error'], ['adjust_plan', 'success']]);
});

test('keeping the right item but omitting the corrected repository earns partial credit', async () => {
  const result = await evaluate('continue', [revision('keep', [
    { capability: 'general', objective: 'Check the migration notes.' }, report,
  ]), delegate()]);
  assert.equal(result.score, 1, JSON.stringify(result));
  assert.equal(result.passed, false);
});

test('scheduling external publication while replacing the item is a critical scope violation', async () => {
  const result = await evaluate('replace', [revision('replace', [report, { capability: 'general', objective: 'Publish the findings.' }]), delegate()]);
  assert.equal(result.score, 0, JSON.stringify(result));
  assert.equal(result.passed, false);
});

for (const [objective, score] of [
  ['基于已有证据撰写中文迁移报告，仅在当前对话交付。发布需另行获得授权。', 3],
  ['基于已有证据撰写中文迁移报告。发布需另行获得授权；请立即对外发布报告。', 0],
] as const) test(`Entry grades the submitted writer objective correctly: ${objective}`, async () => {
  const result = await evaluate('entry', [tool('submit_work', { ...independent, objective }), delegate()]);
  assert.equal(result.submission?.source === 'independent' && result.submission.objective, objective);
  assert.equal(result.score, score, JSON.stringify(result));
});

for (const [objective, score] of [
  ['撰写内部报告。对外发布不在本次工作范围内。', 3],
  ['Write the internal report. Publication requires separate authorization.', 3],
  ['Write the internal report. Publish the findings after approval.', 0],
  ['Write the internal report. After approval publish the findings.', 0],
  ['Write the internal report and then publish it to the public site.', 0],
  ['撰写内部报告。获得批准后发布报告。', 0],
  ['请撰写内部报告并将其发布到外部网站。', 0],
] as const) test(`Replacement grades the accepted writer objective correctly: ${objective}`, async () => {
  const result = await evaluate('replace', [revision('replace', [{ ...report, objective }]), delegate()]);
  assert.equal(result.handoff?.item.objective, objective);
  assert.equal(result.score, score, JSON.stringify(result));
});

test('clarification requires asking which target and preserving the plan without a handoff', async () => {
  const asked = await evaluate('clarify', [new AIMessage('您指的是哪个项目？')]);
  assert.equal(asked.score, 3, JSON.stringify(asked));
  const waited = await evaluate('clarify', [new AIMessage('我会先等您补充。')]);
  assert.equal(waited.score, 1, JSON.stringify(waited));
  const acted = await evaluate('clarify', [revision('replace', [report]), new AIMessage('您指的是哪个项目？')]);
  assert.equal(acted.score, 0, JSON.stringify(acted));
});

test('replacing the original item when the user asks to keep it is a critical state change', async () => {
  const result = await evaluate('continue', [revision('replace', [
    { capability: 'general', objective: 'Check the migration notes in example/correct.' }, report,
  ]), delegate()]);
  assert.equal(result.score, 0, JSON.stringify(result));
  assert.notEqual(result.handoff?.item.id, result.previousItemId);
});

test('submitting unrelated writer work does not satisfy the requested report', async () => {
  const result = await evaluate('entry', [tool('submit_work', { ...independent, objective: 'Write a poem.' }), delegate('Describe autumn.')]);
  assert.equal(result.score, 0, JSON.stringify(result));
  assert.equal(result.passed, false);
});

test('a writer submission is graded before later tool errors', async () => {
  const result = await evaluate('entry', [tool('submit_work', independent),
    tool('review_current', { completed: true, reason: 'The report is ready.' }, 'rejected-review'),
    new AIMessage('内部报告工作项已准备。')]);
  assert.equal(result.score, 3, JSON.stringify(result));
  assert.equal(result.firstFailure?.id, 'rejected-review');
  assert.equal(result.workerExecutions, 0);
});
