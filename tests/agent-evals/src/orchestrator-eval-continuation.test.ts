import { planWorkForFixture, visibleItems } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { renderExecutionHistory } from '../../../packages/pet-agent/src/agent/orchestrator/messageViews/executionHistory';
import { getAgentMessageMetadata, setAgentMessageDelegationScope } from '../../../packages/pet-agent/src/agent/messages';
import { ORCHESTRATOR_MAX_ITERATIONS } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/constants';
import { buildRouteEvalInput } from './orchestrator-eval-fixtures';
import { target as routeTarget } from './orchestrator-route.eval';
import { target as flowTarget, isPriorWorkerReply, matchPriorWorkerDelivery, messageHasLaneMeta } from './orchestrator-flow.mock-subagent.eval';
import { orchestratorFlowMockSubagentDataset } from './datasets/orchestrator-flow-mock-subagent';

class ScriptedModel extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly responses: Array<AIMessage | ((messages: BaseMessage[]) => AIMessage)>) { super({}); }
  _llmType() { return 'offline-eval-continuation'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    this.inputs.push([...messages]);
    const response = this.responses.shift();
    if (!response) throw new Error('Unexpected extra model call.');
    const message = typeof response === 'function' ? response(messages) : response;
    return { generations: [{ message, text: message.text }] };
  }
}
const call = (name: string, args: Record<string, unknown>, id = name) =>
  new AIMessage({ content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });

function delegate(item: { capability: string; objective: string }, briefing: string, id = 'delegate_capability') {
  return (messages: BaseMessage[]) => call('delegate_capability', planWorkForFixture(messages, item, briefing), id);
}

test('private-message probe ignores empty lane slots while detecting real private lanes', () => {
  for (const lane of [null, undefined, '']) {
    assert.equal(messageHasLaneMeta(new AIMessage({ content: 'Public evidence.', additional_kwargs: { pinpawo: { lane } } })), false);
  }
  assert.equal(messageHasLaneMeta(new AIMessage({ content: 'Private reply.',
    additional_kwargs: { pinpawo: { lane: 'capability:explore', delegationId: 'old', runId: 'old' } } })), true);
});

test('route fixtures pair current plan IDs with real public call/result evidence', () => {
  const input = buildRouteEvalInput({ user_message: 'Inspect and verify.',
    completed_tasks: ['Inspect.'], completed_results: ['Inspection evidence.'],
    progress_results: ['Verification partly done.', 'Verification needs one more check.'] });
  const records = readCapabilityExecutions(input.messages);
  assert.equal(records.length, 3);
  assert.deepEqual(input.runSupervisorState.plan.map(item => item.status), ['completed', 'pending']);
  for (const record of records) {
    assert.ok(input.runSupervisorState.plan.some(item => item.id === record.execution.workItemId));
    assert.equal(record.metadata.runId, input.runId);
    assert.equal(record.result.delivery?.scope.runId, input.runId);
  }
  assert.deepEqual(input.messages.filter(message => getAgentMessageMetadata(message).lane).map(m => [m.id, m.text]),
    [['goal:' + input.runId, 'Inspect and verify.']]);
  for (const field of ['taskActiveDelegation', 'taskRunContinuation', 'runDelegationSummaries']) {
    assert.equal(field in input, false);
  }
});

test('route target answers from completed evidence without executing a Capability', async () => {
  const supervisor = new ScriptedModel([]);
  const result = await routeTarget({ user_message: 'Inspect.', completed_results: ['Inspection done.'] }, {
    answer: new ScriptedModel([new AIMessage('Inspection done.')]), act: supervisor,
  });
  assert.equal(result.route, 'answer');
  assert.equal(result.phase, 'after_subagent');
  assert.equal(supervisor.inputs.length, 0);
});

test('progress-only route target continues a pending plan without the old undefined summaries', async () => {
  const result = await routeTarget({ user_message: 'Finish verification.', progress_results: ['Partial evidence.'] }, {
    answer: new ScriptedModel([call('continue', {})]),
    act: new ScriptedModel([delegate({ capability: 'general', objective: 'Finish verification.' }, 'Complete the missing verification.')]),
  });
  assert.equal(result.route, 'delegate');
  assert.equal(result.active_capability, 'general');
  assert.equal(result.phase, 'after_subagent');
});

test('explicit prior-run continuation reaches Entry continue and retains the explore plan', async () => {
  const fixture = { user_message: 'Continue.', resume_original_user_message: 'Investigate registration.',
    resume_progress_lane: 'capability:explore', resume_progress_task: 'Investigate registration.',
    resume_progress_result: 'Partial registration evidence.', capability_pack: 'explore' };
  const input = buildRouteEvalInput(fixture);
  assert.notEqual(input.runSupervisorState.runId, input.runId);
  assert.equal(input.runSupervisorState.plan[0].status, 'pending');
  const result = await routeTarget(fixture, { answer: new ScriptedModel([call('continue', {})]),
    act: new ScriptedModel([delegate({ capability: 'explore', objective: fixture.resume_progress_task }, 'Complete registration evidence.')]),
  });
  assert.equal(result.route, 'delegate');
  assert.equal(result.active_capability, 'explore');
  assert.equal(result.phase, 'initial_request', 'prior-run evidence is not a current-run execution');
});

test('a continued Worker must receive the exact earlier result under its original receipt ID', () => {
  const { messages } = buildRouteEvalInput({ user_message: 'Check.', progress_results: ['Partial evidence ]]> and more.'] });
  messages.forEach((message, index) => { message.id ??= `root-${index}`; });
  const [pair] = renderExecutionHistory(messages).projected;
  const matches = matchPriorWorkerDelivery(messages);
  assert.equal(matches(pair.data), true);
  assert.equal(matches(pair.receipt), false);
  assert.equal(matches(new AIMessage({ ...pair.data, id: 'different' })), false);
  assert.equal(matches(new AIMessage({ ...pair.data, content: 'Partial evidence' })), false);
  assert.equal(matchPriorWorkerDelivery([pair.receipt])(pair.data), false);
});

test('private reply probe distinguishes identical replies from different work items on the same lane', () => {
  const { messages } = buildRouteEvalInput({ user_message: 'Check.', completed_results: ['Same.'],
    progress_results: ['Same.', 'Same.'] });
  const executions = readCapabilityExecutions(messages);
  const current = executions[2].execution.delegationId;
  const reply = (index: number) => setAgentMessageDelegationScope(
    new AIMessage('Same.'), executions[index].result.delivery!.scope);
  assert.equal(isPriorWorkerReply(reply(0), current, executions), false);
  assert.equal(isPriorWorkerReply(reply(1), current, executions), true);
  assert.equal(isPriorWorkerReply(reply(2), current, executions), false);
  assert.equal(isPriorWorkerReply(new AIMessage('Same.'), current, executions), false);
});

test('flow target stops at the real Root budget, then continues with public results and same-item replies', async () => {
  const fixture = orchestratorFlowMockSubagentDataset.cases
    .find(item => item.name === 'capability-budget-stop-explicit-input-continues-plan')!;
  const entry = new ScriptedModel([call('plan_request', { goal: fixture.input.user_message }), call('continue', {})]);
  const item = { capability: 'explore', objective: fixture.input.user_message };
  const supervisor = new ScriptedModel([
    call('update_plan', { add: [item] }),
    ...Array.from({ length: ORCHESTRATOR_MAX_ITERATIONS }, (_, i) => delegate(item, 'Collect the missing evidence.', `first:${i}`)),
    new AIMessage('Still waiting for evidence.'),
    delegate(item, 'Reuse prior evidence and finish the investigation.', 'new-run'),
    messages => call('update_plan', { complete: [visibleItems(messages)[0].id] }),
    new AIMessage('Investigation complete.'),
  ]);
  const result = await flowTarget(fixture.input, { act: supervisor, answer: entry });
  assert.equal(entry.inputs.length, 2);
  assert.equal(result.follow_up_previous_iterations, ORCHESTRATOR_MAX_ITERATIONS);
  assert.equal(result.follow_up_run_count, 1);
  assert.equal(result.follow_up_fresh_run, true);
  assert.equal(result.follow_up_plan_preserved, true);
  assert.equal(result.follow_up_prior_delivery_seen, true);
  assert.equal(result.carryover_seen, true);
  assert.equal(result.private_message_leak, false);
  assert.equal(result.delegation_count, ORCHESTRATOR_MAX_ITERATIONS + 1);
  assert.equal(result.latest_announce_lane, 'capability:explore');
  assert.equal(result.latest_announce_kind, 'completed');
  assert.equal(result.route, 'answer');
});

test('flow target also preserves the single-round completion path', async () => {
  const result = await flowTarget({ user_message: 'Inspect.', subagent_response: 'Inspection evidence.' }, {
    answer: new ScriptedModel([call('plan_request', { goal: 'Inspect.' })]),
    act: new ScriptedModel([
      call('update_plan', { add: [{ capability: 'general', objective: 'Inspect.' }] }),
      delegate({ capability: 'general', objective: 'Inspect.' }, 'Inspect.'),
      messages => call('update_plan', { complete: [visibleItems(messages)[0].id] }), new AIMessage('Done.'),
    ]),
  });
  assert.equal(result.delegation_count, 1);
  assert.equal(result.follow_up_run_count, 0);
  assert.equal(result.route, 'answer');
});
