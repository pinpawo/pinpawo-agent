import { parseSupervisorControl, supervisorReply } from './testing';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { getAgentMessageMetadata, setAgentMessageMetadata, queryAgentMessages } from '../../messages';
import { submitWorkPlan } from './tools/submitWorkTool';
import { reviewCurrent } from './tools/reviewCurrentTool';
import { acceptanceGoal } from './state';
import { planDelegationContext, delegationMessages } from './tools/delegateCapabilityTool';
import { executionForFixture } from './testingExecution';

import { identity, workItemId, type SupervisorControlContext } from './controlContext';
import { supervisorWorkMessages } from './workMessages';
import { createCapabilityExecutionMessage, readCapabilityExecutions, type CapabilityExecutionRecord } from '../executionMessages';
import { createRunSupervisorProbe } from './testing';
import { createCapabilityCatalog } from './capabilityCatalog';
import { createCapabilityDisclosureState } from './capabilityDisclosure';
import { compileAgentRegistry } from '../registry';
import { defineInstructionDocument } from '../../../types/capability';

const taskA = { capability: 'general', objective: 'Inspect A.' };
const taskB = { capability: 'general', objective: 'Inspect B.' };
function buildFixtureExecution(input: SupervisorControlContext, args: typeof taskA & { briefing: string }, id: string) {
  const { workItemId, goal, origin } = planDelegationContext(input.state, args);
  const work = { item: { id: workItemId, capability: args.capability, objective: args.objective }, briefing: args.briefing, goal, origin };
  return executionForFixture(work, input.runId, id);
}
function context(overrides: Partial<SupervisorControlContext> = {}): SupervisorControlContext {
  return { state: { runId: null, goal: null, plan: [] }, runId: 'r1', taskId: 't1', userRequest: 'Inspect the project.',
    mode: 'entry', allowedCapabilityNames: ['general'], messages: [], ...overrides };
}
function control(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ id: `request:${id}`, content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}
function dispatchResult(input: SupervisorControlContext, id = 'execute-first') {
  const briefing = 'Execute the current objective.';
  const args = { ...taskA, briefing };
  const { workItemId, goal, origin } = planDelegationContext(input.state, args);
  const work = { item: { id: workItemId, ...taskA }, briefing, goal, origin };
  return { runSupervisorState: input.state, messages: delegationMessages(input, [control('delegate_capability', args, id)], work, id) };
}
function resultFor(input: SupervisorControlContext, dispatch: AIMessage) {
  const execution = buildFixtureExecution(input, { ...taskA, briefing: 'Execute current objective.' }, dispatch.tool_calls![0].id!);
  const metadata = getAgentMessageMetadata(dispatch);
  return createCapabilityExecutionMessage({ callId: dispatch.tool_calls![0].id!, execution, metadata,
    result: { status: 'returned', delivery: {
      id: 'delivery', task: execution.task, text: 'Verified execution evidence.', scope: {
        runId: metadata.runId as string, taskId: metadata.taskId as string, delegationId: execution.delegationId, lane: `capability:${execution.capability}`,
      },
    } } });
}
function returned() {
  const initial = context();
  const input = { ...initial, state: submitWorkPlan(initial, { source: 'plan', tasks: [taskA, taskB] }, 'plan', null) };
  const dispatch = dispatchResult(input).messages[0] as AIMessage;
  return { ...input, mode: 'boundary' as const, messages: [dispatch, resultFor(input, dispatch)] };
}

test('acceptance ignores results that are not this call\'s main record and rejects corrupted ones', () => {
  const first = returned();
  const original = first.messages.at(-1) as ToolMessage;
  const withResult = (mutate: (m: ToolMessage) => void) => {
    const message = new ToolMessage({ ...original });
    mutate(message);
    return { ...first, messages: [...first.messages.slice(0, -1), message] };
  };
  for (const mutate of [
    (m: ToolMessage) => { setAgentMessageMetadata(m, { lane: 'capability:general' }); },
    (m: ToolMessage) => { setAgentMessageMetadata(m, { runId: 'other-run' }); },
    (m: ToolMessage) => { m.tool_call_id = 'other-call'; },
  ]) {
    assert.throws(() => reviewCurrent(withResult(mutate), { completed: true, reason: 'Accept' }), /returned delivery/);
  }
  const record = original.artifact as CapabilityExecutionRecord & { kind: 'executed' };
  for (const mutate of [
    (m: ToolMessage) => { m.status = 'error'; },
    (m: ToolMessage) => { m.artifact = { ...record, execution: { ...record.execution, delegationId: 'other' } }; },
    (m: ToolMessage) => { m.artifact = record.execution; },
  ]) {
    assert.throws(() => reviewCurrent(withResult(mutate), { completed: true, reason: 'Accept' }), /Corrupted delegate_capability record/);
  }
  // Content is only the model-facing rendering; readers never depend on it.
  assert.ok(reviewCurrent(withResult((m) => { m.content = '{invalid'; }), { completed: true, reason: 'Accept' }));
  const retry = dispatchResult(first, 'retry');
  const dispatch = retry.messages.at(-1) as AIMessage;
  for (const status of ['missing_deliverable'] as const) {
    const failure = createCapabilityExecutionMessage({ callId: dispatch.tool_calls![0].id!,
      execution: buildFixtureExecution(first, { ...taskA, briefing: 'Execute current objective.' }, dispatch.tool_calls![0].id!),
      result: { status, delivery: null }, metadata: getAgentMessageMetadata(dispatch) });
    const input = { ...first, messages: [...first.messages, ...retry.messages, failure] };
    assert.throws(() => reviewCurrent(input, { completed: true, reason: 'Old evidence' }), /returned delivery/);
    assert.ok(buildFixtureExecution(input, { ...taskA, briefing: 'Execute current objective.' }, 'next-call'));
  }
});

test('each tool call has its own execution identity and preserves the model briefing verbatim', () => {
  const input = returned();
  const before = readCapabilityExecutions(input.messages)[0].execution;
  const args = { ...taskA, briefing: 'Use the returned evidence; verify the missing detail only.' };
  const next = buildFixtureExecution(input, args, 'next-call');
  const retry = buildFixtureExecution(input, args, 'next-call');
  const fresh = buildFixtureExecution({ ...input, runId: 'r2' }, args, 'next-call');
  assert.notEqual(next.delegationId, before.delegationId);
  assert.equal(retry.delegationId, next.delegationId, 'native replay of the same call preserves identity');
  assert.notEqual(fresh.delegationId, next.delegationId);
  assert.equal(next.briefing, args.briefing);
  assert.equal('mode' in next, false);
});

test('plan revision preserves completed work, supersedes replaced executions and calibrates beside the goal', () => {
  const input = returned();
  const completed = reviewCurrent(input, { completed: true, reason: 'Verified' });
  const next = { ...input, state: completed };
  const revision = { reason: 'Use A evidence', currentTask: 'keep' as const };
  const args = { source: 'plan' as const, tasks: [taskB], revision };
  const revised = submitWorkPlan(next, args, 'adjust', completed);
  assert.equal(revised.plan[0].status, 'completed');
  assert.equal(revised.plan[1].id, completed.plan[1].id);
  assert.equal(revised.goal, completed.goal);
  assert.equal('adjustedGoal' in revised, false);
  const calibrated = submitWorkPlan(next, { ...args, revision: { ...revision, adjustedGoal: 'Inspect B only.' } }, 'calibrate', completed);
  assert.equal(calibrated.goal, completed.goal, 'the authorized goal never changes');
  assert.equal(calibrated.adjustedGoal, 'Inspect B only.');
  assert.equal(acceptanceGoal(calibrated), 'Inspect B only.');
  assert.equal(submitWorkPlan({ ...next, state: calibrated }, args, 'later', calibrated).adjustedGoal, 'Inspect B only.',
    'a later adjustment keeps the calibration unless it recalibrates');
  assert.equal(reviewCurrent({ ...input, state: { ...input.state, adjustedGoal: 'Inspect B only.' } },
    { completed: true, reason: 'Verified' }).adjustedGoal, 'Inspect B only.');
  const replaced = submitWorkPlan(input, { ...args, revision: { ...revision, currentTask: 'replace' } }, 'replace', input.state);
  assert.deepEqual(replaced.plan.map(t => t.status), ['superseded', 'pending']);
  assert.equal(replaced.plan[0].id, input.state.plan[0].id);
});

test('a plan takes the cleared run request, keeps an established goal and never replaces unfinished work', () => {
  const args = { source: 'plan' as const, tasks: [taskB] };
  // plan_request clears the snapshot, so the plan takes this run's resolved request.
  assert.equal(submitWorkPlan(context(), args, 'entry', null).goal, 'Inspect the project.');
  // After continue the run request is just the continuation utterance.
  const carried = { runId: 'r1', goal: 'Refactor the parser.', plan: [{ ...taskA, id: 'old', status: 'completed' as const }] };
  const continued = context({ state: carried, mode: 'boundary', userRequest: '继续' });
  assert.equal(submitWorkPlan(continued, args, 'boundary', carried).goal, 'Refactor the parser.');
  const unfinished = { ...carried, plan: [{ ...taskA, id: 'open', status: 'pending' as const }] };
  assert.throws(() => submitWorkPlan(context({ state: unfinished, mode: 'boundary' }), args, 'replace', unfinished), /submit a revision/);
});

test('a revision requires an active plan adopted by the current run', () => {
  const input = returned();
  const args = { source: 'plan' as const, tasks: [taskB], revision: { reason: 'New requirement', currentTask: 'replace' as const } };
  const emptyCurrent = { ...input.state, plan: [] };
  const parked = { ...input.state, runId: 'earlier-run' };
  for (const plan of [null, emptyCurrent, parked]) {
    assert.throws(() => submitWorkPlan(context({ state: plan ?? parked }), args, 'revision', plan), /no active plan/);
  }
});

test('scripted fixtures read historical plan revisions as unified submissions', () => {
  const revision = { reason: 'Use A evidence', currentTask: 'keep', adjustedGoal: 'Inspect B only.' };
  const request = control('adjust_plan', { ...revision, tasks: [taskB] }, 'historical-revision');
  const [call] = request.tool_calls!;
  assert.deepEqual(parseSupervisorControl(call), { name: 'submit_work', args: { source: 'plan', tasks: [taskB], revision } });
  assert.equal(call.name, 'adjust_plan');
  assert.equal(call.id, 'historical-revision');
});

test('review fails the run when a planned task has lost its goal', () => {
  const input = returned();
  assert.throws(() => reviewCurrent({ ...input, state: { ...input.state, goal: null } }, { completed: false, reason: 'Retry' }),
    /no goal/);
  assert.throws(() => reviewCurrent({ ...input, state: { runId: 'r1', goal: null, plan: [] } }, { completed: false, reason: 'Retry' }),
    /no task to review/, 'a missing plan stays a correctable decision');
});

test('work projection keeps the delegation call as the model produced it', () => {
  const request = control('delegate_capability', { ...taskA, briefing: 'Execute the current objective.' }, 'native-call');
  const projected = supervisorWorkMessages(context(), [request], true);
  const projectedCall = (projected[0] as AIMessage).tool_calls![0];
  assert.equal(projectedCall.id, 'native-call');
  assert.deepEqual(projectedCall.args, request.tool_calls![0].args);
  assert.equal(request.tool_calls![0].id, 'native-call');
  assert.equal(getAgentMessageMetadata(projected[0]).execution, undefined);
  assert.equal(queryAgentMessages(projected).main().select().messages.length, 1);
});

test('normalized Root handoff preserves native call identity and unrelated reasoning metadata', () => {
  const input = context();
  const args = { ...taskA, briefing: 'Verify A.' };
  const raw = { id: 'native-call', type: 'function' as const, function: { name: 'delegate_capability', arguments: JSON.stringify(args) } };
  const request = control('delegate_capability', args, 'native-call');
  const call = { ...request.tool_calls![0], type: 'tool_call' as const };
  const reasoning = { type: 'reasoning' as const, reasoning: 'Keep signed thinking.', signature: 'signature' };
  const usage = { input_tokens: 10, output_tokens: 3, total_tokens: 13 };
  const original = new AIMessage({ ...request,
    content: [reasoning, call], response_metadata: { output_version: 'v1', model_provider: 'anthropic' }, usage_metadata: usage,
    additional_kwargs: { tool_calls: [raw], reasoning_content: 'reasoning kept with provider history' } });
  const work = { item: { id: 'plan-a', ...taskA }, goal: input.userRequest, briefing: 'Verify A.',
    origin: { source: 'plan' as const } };
  const [handoff] = delegationMessages(input, [original], work, 'native-call');
  assert.ok(AIMessage.isInstance(handoff));
  assert.deepEqual(handoff.tool_calls, [{ ...call, args: work }]);
  assert.deepEqual(handoff.contentBlocks, [reasoning, { ...call, args: work }]);
  assert.deepEqual(handoff.response_metadata, original.response_metadata);
  assert.deepEqual(handoff.usage_metadata, usage);
  assert.equal(handoff.additional_kwargs.reasoning_content, original.additional_kwargs.reasoning_content);
  assert.equal(getAgentMessageMetadata(handoff).source, 'supervisor');
  assert.equal(handoff.additional_kwargs.tool_calls, undefined);
  const serialized = handoff.toJSON();
  assert.equal(serialized.type, 'constructor');
  assert.deepEqual(serialized.kwargs.tool_calls, [{ ...call, args: work }]);
  assert.deepEqual(original.additional_kwargs.tool_calls, [raw]);
  assert.deepEqual(original.contentBlocks, [reasoning, call]);
});

test('normalized Root handoff drops the legacy provider block and its streamed arguments', () => {
  const input = context();
  const args = { ...taskA, briefing: 'Verify A.' };
  const request = control('delegate_capability', args, 'native-call');
  const thinking = { type: 'thinking', thinking: 'Keep this thinking.', signature: 'signature', index: 0 };
  const original = new AIMessage({ ...request, response_metadata: { model_provider: 'anthropic' }, content: [
    thinking,
    { type: 'tool_use', id: 'native-call', name: 'delegate_capability', input: '', index: 1 },
    { type: 'input_json_delta', input: JSON.stringify(args), index: 1 },
  ] });
  const work = { item: { id: 'plan-a', ...taskA }, goal: input.userRequest, briefing: 'Verify A.',
    origin: { source: 'plan' as const } };
  const [handoff] = delegationMessages(input, [original], work, 'native-call');
  assert.ok(AIMessage.isInstance(handoff));
  assert.deepEqual(handoff.tool_calls, [{ ...request.tool_calls![0], args: work }]);
  assert.deepEqual(handoff.content, [thinking]);
  const serialized = handoff.toJSON();
  assert.equal(serialized.type, 'constructor');
  assert.deepEqual(serialized.kwargs.content, [thinking]);
});

class Model extends BaseChatModel {
  readonly inputs: BaseMessage[][] = [];
  constructor(private readonly responses: AIMessage[]) { super({}); }
  _llmType() { return 'native-supervisor-decisions'; }
  bindTools() { return this; }
  async _generate(messages: BaseMessage[]) {
    const message = this.responses[this.inputs.length];
    assert.ok(message, 'unexpected extra model turn');
    this.inputs.push(messages);
    return { generations: [{ message, text: message.text }] };
  }
}
const catalog = createCapabilityCatalog({ registry: compileAgentRegistry({ toolkits: [], capabilities: [{
  name: 'general', description: 'Inspect', uses: [], instructions: defineInstructionDocument({ content: 'Inspect and report.' }),
}] }) });
async function probe(input: SupervisorControlContext, responses: AIMessage[]) {
  const model = new Model(responses);
  const result = await createRunSupervisorProbe({ model }).invoke({
    ...input, work: 'plan', inputId: `${input.mode}:input`, catalog,
    capabilityDisclosure: createCapabilityDisclosureState({ catalog }),
  });
  return { result, model };
}

test('submitting a plan preserves the independent item when its confirmed briefing is delegated', async () => {
  const args = { ...taskA, briefing: 'Inspect A separately.' };
  for (const lastSubmission of ['independent', 'plan'] as const) {
    const plan = control('submit_work', { source: 'plan', tasks: [taskA] }, 'plan');
    const independent = control('submit_work', { source: 'independent', ...args }, 'independent');
    const { result } = await probe(context(), [
      ...(lastSubmission === 'independent' ? [plan, independent] : [independent, plan]),
      control('delegate_capability', args, 'execute'),
    ]);
    const handoff = result.messages.at(-1);
    assert.ok(AIMessage.isInstance(handoff));
    assert.deepEqual(handoff.tool_calls![0].args.origin, { source: 'independent' });
    assert.equal(handoff.tool_calls![0].args.item.id, workItemId('r1', 'independent'));
    const history = queryAgentMessages(result.messages);
    const privateRecords = history.supervisor('r1').select().messages;
    const order = lastSubmission === 'independent' ? ['plan', 'independent'] : ['independent', 'plan'];
    assert.deepEqual(privateRecords.map(message => AIMessage.isInstance(message)
      ? message.tool_calls![0].id : (message as ToolMessage).tool_call_id), order.flatMap(id => [id, id]));
    assert.deepEqual(history.main().select().messages, [handoff]);
    assert.ok(result.work === 'plan');
    assert.equal(result.runSupervisorState.plan[0].id, workItemId('r1', 'plan'));
  }
});

test('native parent handoff carries updated plan and model briefing without a fake result', async () => {
  const input = returned();
  const { result, model } = await probe(input, [
    control('review_current', { completed: false, reason: 'Verify missing evidence' }, 'review'),
    control('delegate_capability', { ...taskA, briefing: 'Execute the current objective.' }, 'execute'),
  ]);
  assert.equal(model.inputs.length, 2);
  assert.ok(model.inputs.at(-1)!.some(message => AIMessage.isInstance(message)
    && message.tool_calls?.some(call => call.name === 'review_current' && call.args.reason === 'Verify missing evidence')));
  assert.deepEqual(result.runSupervisorState, input.state);
  assert.equal(result.messages.some(m => ToolMessage.isInstance(m) && m.name === 'delegate_capability'), false);
  assert.equal(getAgentMessageMetadata(result.messages.at(-1)!).execution, undefined);
});

test('review then plan revision shares current plan state before native handoff', async () => {
  const input = returned();
  const [first, second] = input.state.plan;
  const superseded = { ...taskB, objective: 'Prior scope for B.', id: 'superseded-b', status: 'superseded' as const };
  input.state.plan = [first, superseded, second];
  const remaining = { ...taskB, objective: 'Inspect only the missing evidence for B.' };
  const { result } = await probe(input, [
    control('review_current', { completed: true, reason: 'A verified' }, 'review'),
    control('submit_work', { source: 'plan', tasks: [remaining], revision: { reason: 'Use A evidence', currentTask: 'keep' } }, 'revise'),
    control('delegate_capability', { ...remaining, briefing: 'Execute the current objective.' }, 'execute'),
  ]);
  assert.ok(result.work === 'plan');
  const reviewed = [{ ...first, status: 'completed' }, superseded, second];
  assert.deepEqual(result.runSupervisorState.plan, [...reviewed.slice(0, 2), { ...second, ...remaining }]);
  for (const [name, id] of [['review_current', 'review'], ['submit_work', 'revise']]) {
    const receipt = result.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === id);
    assert.ok(ToolMessage.isInstance(receipt));
    assert.equal(receipt.name, name);
    assert.deepEqual(JSON.parse(receipt.text), { plan: name === 'review_current'
      ? { ...result.runSupervisorState, plan: reviewed } : result.runSupervisorState });
  }
  const dispatch = result.messages.at(-1);
  assert.ok(AIMessage.isInstance(dispatch));
  assert.deepEqual(dispatch.tool_calls?.[0].args.origin, { source: 'plan' });
  assert.deepEqual(dispatch.tool_calls?.[0].args.item, { id: second.id, ...remaining });
});

test('Supervisor rejects an incomplete or different Plan item before the native Root handoff', async () => {
  const briefing = 'Verify the missing evidence.';
  const wrongCalls = [
    control('delegate_capability', { briefing }, 'missing-item'),
    control('delegate_capability', { ...taskB, briefing }, 'skipped-current'),
    control('delegate_capability', { ...taskA, capability: 'other', briefing }, 'different-capability'),
  ];
  const { result, model } = await probe(returned(), [
    ...wrongCalls, control('delegate_capability', { ...taskA, briefing }, 'current-item'),
  ]);
  const errors = model.inputs.at(-1)!.filter((message): message is ToolMessage =>
    ToolMessage.isInstance(message) && message.status === 'error');
  assert.deepEqual(errors.map(message => message.tool_call_id), wrongCalls.map(message => message.tool_calls![0].id));
  const dispatch = result.messages.at(-1);
  assert.ok(AIMessage.isInstance(dispatch));
  assert.equal(dispatch.tool_calls![0].id, 'current-item');
  assert.deepEqual(dispatch.tool_calls![0].args.item, { id: result.runSupervisorState.plan[0].id, ...taskA });
});

test('a natural question commits the plan without dispatching it', async () => {
  const { result } = await probe(context(), [
    control('submit_work', { source: 'plan', tasks: [taskA] }, 'plan'), new AIMessage('Which destination?'),
  ]);
  assert.equal(supervisorReply(result), 'Which destination?');
  assert.ok(result.work === 'plan');
  assert.equal(result.runSupervisorState.plan[0].status, 'pending');
  const receipt = result.messages.find(message => ToolMessage.isInstance(message) && message.name === 'submit_work');
  assert.ok(receipt);
  assert.deepEqual(JSON.parse(receipt.text), { plan: result.runSupervisorState });
  assert.deepEqual(queryAgentMessages(result.messages).main().select().messages.map(m => m.text), ['Which destination?']);
});

test('correcting delegation arguments preserves the review conversation', async () => {
  const { result, model } = await probe(returned(), [
    control('review_current', { completed: false, reason: 'Verify missing evidence' }, 'review'),
    control('delegate_capability', { planItemId: 'invented' }, 'invalid'),
    control('delegate_capability', { ...taskA, briefing: 'Execute the current objective.' }, 'corrected'),
  ]);
  assert.equal(model.inputs.length, 3);
  assert.ok(model.inputs.at(-1)!.some(message => AIMessage.isInstance(message)
    && message.tool_calls?.some(call => call.name === 'review_current' && call.args.reason === 'Verify missing evidence')));
  const error = result.messages.find(m => ToolMessage.isInstance(m) && m.tool_call_id === 'invalid') as ToolMessage;
  assert.equal(error.status, 'error');
});


test('final publication preserves structured model content and usage without a private reply copy', async () => {
  const content = [{ type: 'text' as const, text: '  Choose a destination.  ' }];
  const usage = { input_tokens: 12, output_tokens: 4, total_tokens: 16 };
  const { result } = await probe(context(), [new AIMessage({ id: 'final-model', content, usage_metadata: usage })]);
  assert.equal(result.messages.length, 1);
  const message = result.messages[0] as AIMessage;
  assert.deepEqual(message.content, content);
  assert.deepEqual(message.usage_metadata, usage);
  assert.equal(message.id, identity('supervisor-message', context().runId, 'final-model'));
  assert.equal(queryAgentMessages(result.messages).main().select().messages[0], message);
  assert.equal(queryAgentMessages(result.messages).supervisor(context().runId).select().messages.length, 0);
});

test('dispatch keeps a streamed call as one call', () => {
  const call = { name: 'delegate_capability', args: { ...taskA, briefing: 'Execute the current objective.' }, id: 'call-A', type: 'tool_call' as const };
  const streamed = new AIMessage({
    id: 'request:call-A', content: [{ type: 'reasoning', reasoning: 'think' }, { ...call }], tool_calls: [call],
    response_metadata: { output_version: 'v1' },
  });
  const [dispatch] = supervisorWorkMessages(context(), [streamed], true) as AIMessage[];
  const rebuilt = new AIMessage({ ...dispatch });
  assert.deepEqual(rebuilt.tool_calls?.map((item) => item.id), ['call-A']);
});
