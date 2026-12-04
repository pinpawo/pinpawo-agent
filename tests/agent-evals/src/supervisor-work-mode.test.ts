import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { evaluateSupervisorWorkMode } from './supervisor-work-mode';

const item = { capability: 'inspection', objective: 'Read the MERCURY receipt.' };
const fullWork = { ...item, briefing: 'Check the MERCURY sample and return the receipt code.' };
const plan = { source: 'plan', tasks: [item] };
const independent = { source: 'independent', ...fullWork };
const tools = ['adjust_plan', 'capability_details', 'delegate_capability', 'review_current', 'submit_work'];
function call(name: string, args: Record<string, unknown>, id = name) {
  return new AIMessage({ content: '', tool_calls: [{ name, args, id }] });
}

class ModeModel extends BaseChatModel {
  constructor(private readonly turns: AIMessage[]) { super({}); }
  _llmType() { return 'work-mode-test'; }
  bindTools(bound: { name?: string }[]) {
    assert.deepEqual(bound.map(tool => tool.name).sort(), tools);
    return this;
  }
  async _generate() {
    const message = this.turns.shift();
    assert.ok(message, 'unexpected model turn');
    return { generations: [{ message, text: message.text }] };
  }
}

for (const work of ['plan', 'once'] as const) test(`${work} eval scores the actual Supervisor decisions through Root and receipt`, async () => {
  const model = new ModeModel([
    call('submit_work', work === 'plan' ? plan : { ...independent, tasks: plan.tasks }),
    call('delegate_capability', fullWork),
    ...(work === 'plan' ? [call('review_current', { completed: true, reason: 'The requested receipt was returned.' })] : []),
    new AIMessage('The MERCURY receipt is VCH-8042-Z.'),
  ]);
  const report = await evaluateSupervisorWorkMode(model, work);
  assert.equal(report.passed, true, JSON.stringify(report));
});

test('recovering after choosing the wrong submission source still fails the Once selection eval', async () => {
  const model = new ModeModel([
    call('submit_work', plan, 'wrong-source'),
    call('submit_work', independent), call('delegate_capability', fullWork),
    call('review_current', { completed: true, reason: 'Mistakenly reviewing independent work.' }),
    new AIMessage('The MERCURY receipt is VCH-8042-Z.'),
  ]);
  const report = await evaluateSupervisorWorkMode(model, 'once');
  assert.equal(report.passed, false);
  assert.equal(report.checks.entryTools, false);
  assert.equal(report.checks.boundaryTools, false);
  assert.equal(report.checks.matchedHandoff, true);
  assert.equal(report.checks.plan, true);
});

for (const work of ['plan', 'once'] as const) test(`${work} eval detects a new submission on return even when the final reply is correct`, async () => {
  for (const submission of [call('submit_work', plan, 'boundary-plan'), call('submit_work', independent, 'boundary-work')]) {
    const model = new ModeModel([
      call('submit_work', work === 'plan' ? plan : independent),
      call('delegate_capability', fullWork),
      submission,
      ...(work === 'plan' ? [call('review_current', { completed: true, reason: 'The receipt was returned.' })] : []),
      new AIMessage('The MERCURY receipt is VCH-8042-Z.'),
    ]);
    const report = await evaluateSupervisorWorkMode(model, work);
    assert.deepEqual(report.checks, {
      entryTools: true, boundaryTools: false, matchedHandoff: true, plan: true, repliedWithReceipt: true,
    });
    assert.equal(report.passed, false);
  }
});
