import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { getAgentMessageMetadata, setAgentMessageMetadata, queryAgentMessages } from '../../messages';
import { adjustPlan } from './tools/adjustPlanTool';
import { submitWorkPlan } from './tools/submitWorkTool';
import { reviewCurrent } from './tools/reviewCurrentTool';
import { acceptanceGoal, currentSupervisorTask } from './state';
import { delegationMessages } from './tools/delegateCapabilityTool';
import { delegateCapabilitySchema } from './protocol';
import { executionForFixture } from './testingExecution';

import { identity, workItemId, type SupervisorControlContext } from './controlContext';
import { supervisorWorkMessages } from './workMessages';
import { previousSupervisorWork } from '../messageViews/retention';
import { createCapabilityExecutionMessage, readCapabilityExecutions, type CapabilityExecutionRecord } from '../executionMessages';
import { createRunSupervisorProbe, currentPlanWorkForFixture, parseSupervisorControl, planWorkForFixture, supervisorReply } from './testing';
import { createCapabilityCatalog } from './capabilityCatalog';
import { createCapabilityDisclosureState } from './capabilityDisclosure';
import { compileAgentRegistry } from '../registry';
import { defineInstructionDocument } from '../../../types/capability';

const taskA = { capability: 'general', objective: 'Inspect A.' };
const taskB = { capability: 'general', objective: 'Inspect B.' };
type Fixture = SupervisorControlContext & { messages: BaseMessage[] };
function buildFixtureExecution(input: SupervisorControlContext, briefing: string, id: string) {
  const task = currentSupervisorTask(input.state);
  assert.ok(task);
  const { id: workItemId, capability, objective } = task;
  return executionForFixture({ item: { id: workItemId, capability, objective }, briefing,
    goal: acceptanceGoal(input.state), origin: { source: 'plan' } }, input.runId, id);
}
function context(overrides: Partial<Fixture> = {}): Fixture {
  return { state: { runId: null, goal: null, plan: [] }, runId: 'r1', userRequest: 'Inspect the project.',
    mode: 'entry', allowedCapabilityNames: ['general'], messages: [], ...overrides };
}
function control(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ id: `request:${id}`, content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}
function dispatchResult(input: SupervisorControlContext, id = 'execute-first') {
  const work = currentPlanWorkForFixture(input.state, 'Execute the current objective.');
  return { runSupervisorState: input.state, messages: delegationMessages(input, [control('delegate_capability', work, id)], id) };
}
function resultFor(input: SupervisorControlContext, dispatch: AIMessage) {
  const [call] = dispatch.tool_calls!;
  const goal = acceptanceGoal(input.state);
  const execution = buildFixtureExecution(input, delegateCapabilitySchema.parse(call.args).briefing ?? '', call.id!);
  const metadata = getAgentMessageMetadata(dispatch);
  return createCapabilityExecutionMessage({ callId: call.id!, goal, execution, metadata,
    result: { status: 'returned', delivery: {
      id: 'delivery', task: execution.task, text: 'Verified execution evidence.', scope: {
        runId: metadata.runId as string as string, delegationId: execution.delegationId, lane: `capability:${execution.capability}`,
      },
    } } });
}
function returned() {
  const initial = context();
  const input = { ...initial, state: submitWorkPlan(initial, { source: 'plan', tasks: [taskA, taskB] }, 'plan', null) };
  const dispatch = dispatchResult(input).messages[0] as AIMessage;
  return { ...input, mode: 'boundary' as const, messages: [dispatch, resultFor(input, dispatch)] };
}

test('only successful paired controls preceding settled work make a historical dispatch replayable', () => {
  const run = returned();
  const pair = (name: string, id: string, status: 'success' | 'error' = 'success') =>
    supervisorWorkMessages(run, [
      control(name, name === 'submit_work' ? { source: 'plan', tasks: [taskA, taskB] } : {}, id),
      new ToolMessage({ name, tool_call_id: id, status, content: id }),
    ]);
  const submit = pair('submit_work', 'plan');
  const review = pair('review_current', 'review');
  const noise = [...pair('capability_details', 'discovery'), ...pair('delegate_capability', 'early', 'error'),
    ...pair('submit_work', 'bad', 'error'), ...pair('unknown', 'other')];
  const messages = [...noise, ...submit, ...run.messages, ...review];
  const selected = previousSupervisorWork(messages, 'fresh');
  assert.deepEqual(selected.runIds, [run.runId]);
  assert.deepEqual([...selected.controls], [...submit, ...review]);
  assert.equal(previousSupervisorWork(messages, run.runId).controls.size, 0);
  assert.equal(previousSupervisorWork([...run.messages, ...submit], 'fresh').controls.size, 0);
  assert.equal(previousSupervisorWork([...noise, submit[0], ...run.messages], 'fresh').controls.size, 0);
});

test('execution history excludes unmatched results and rejects corrupted records', () => {
  const first = returned();
  const original = first.messages.at(-1) as ToolMessage;
  const withResult = (mutate: (m: ToolMessage) => void) => {
    const message = new ToolMessage({ ...original });
    mutate(message);
    return [...first.messages.slice(0, -1), message];
  };
  for (const mutate of [
    (m: ToolMessage) => { setAgentMessageMetadata(m, { lane: 'capability:general' }); },
    (m: ToolMessage) => { setAgentMessageMetadata(m, { runId: 'other-run' }); },
    (m: ToolMessage) => { m.tool_call_id = 'other-call'; },
  ]) {
    assert.deepEqual(readCapabilityExecutions(withResult(mutate)), []);
  }
  const record = original.artifact as CapabilityExecutionRecord & { kind: 'executed' };
  for (const mutate of [
    (m: ToolMessage) => { m.status = 'error'; },
    (m: ToolMessage) => { m.artifact = { ...record, execution: { ...record.execution, delegationId: 'other' } }; },
    (m: ToolMessage) => { m.artifact = record.execution; },
  ]) {
    assert.throws(() => readCapabilityExecutions(withResult(mutate)), /Corrupted delegate_capability record/);
  }
  // Content is only the model-facing rendering; readers never depend on it.
  assert.deepEqual(readCapabilityExecutions(withResult(m => { m.content = '{invalid'; })),
    readCapabilityExecutions(first.messages));
});

test('a failed retry remains in execution history independently of plan review', () => {
  const first = returned();
  const retry = dispatchResult(first, 'retry');
  const dispatch = retry.messages.at(-1) as AIMessage;
  const failure = createCapabilityExecutionMessage({ callId: dispatch.tool_calls![0].id!, goal: acceptanceGoal(first.state),
    execution: buildFixtureExecution(first, 'Execute the current objective.', dispatch.tool_calls![0].id!),
    result: { status: 'missing_deliverable', delivery: null }, metadata: getAgentMessageMetadata(dispatch) });
  const input = { ...first, messages: [...first.messages, ...retry.messages, failure] };
  const facts = readCapabilityExecutions(input.messages);
  assert.deepEqual(facts.map(item => item.result.status), ['returned', 'missing_deliverable']);
  assert.deepEqual(reviewCurrent(input, { completed: false, reason: 'Retry.' }), first.state);
  assert.ok(buildFixtureExecution(input, 'Execute the current objective.', 'next-call'));
  const accepted = reviewCurrent(input, { completed: true, reason: 'The earlier verification suffices.' });
  assert.equal(accepted.plan[0].status, 'completed');
  assert.deepEqual(readCapabilityExecutions(input.messages), facts);
});

test('each tool call has its own execution identity and preserves the model briefing verbatim', () => {
  const input = returned();
  const before = readCapabilityExecutions(input.messages)[0].execution;
  const briefing = 'Use the returned evidence and verify the missing detail only.';
  const next = buildFixtureExecution(input, briefing, 'next-call');
  const retry = buildFixtureExecution(input, briefing, 'next-call');
  const fresh = buildFixtureExecution({ ...input, runId: 'r2' }, briefing, 'next-call');
  assert.notEqual(next.delegationId, before.delegationId);
  assert.equal(retry.delegationId, next.delegationId, 'native replay of the same call preserves identity');
  assert.notEqual(fresh.delegationId, next.delegationId);
  assert.equal(next.briefing, briefing);
  assert.equal('mode' in next, false);
});

test('plan revision preserves completed work, supersedes replaced executions and calibrates beside the goal', () => {
  const input = returned();
  const completed = reviewCurrent(input, { completed: true, reason: 'Verified' });
  const next = { ...input, state: completed };
  const revision = { reason: 'Use A evidence', currentTask: 'keep' as const };
  const args = { tasks: [taskB], ...revision };
  const revised = adjustPlan(next, args, 'adjust', completed);
  assert.equal(revised.plan[0].status, 'completed');
  assert.equal(revised.plan[1].id, completed.plan[1].id);
  assert.equal(revised.goal, completed.goal);
  assert.equal('adjustedGoal' in revised, false);
  const calibrated = adjustPlan(next, { ...args, adjustedGoal: 'Inspect B only.' }, 'calibrate', completed);
  assert.equal(calibrated.goal, completed.goal, 'the authorized goal never changes');
  assert.equal(calibrated.adjustedGoal, 'Inspect B only.');
  assert.equal(acceptanceGoal(calibrated), 'Inspect B only.');
  assert.equal(adjustPlan({ ...next, state: calibrated }, args, 'later', calibrated).adjustedGoal, 'Inspect B only.',
    'a later adjustment keeps the calibration unless it recalibrates');
  assert.equal(reviewCurrent({ ...input, state: { ...input.state, adjustedGoal: 'Inspect B only.' } },
    { completed: true, reason: 'Verified' }).adjustedGoal, 'Inspect B only.');
  const replaced = adjustPlan(input, { ...args, currentTask: 'replace' }, 'replace', input.state);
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
  assert.throws(() => submitWorkPlan(context({ state: unfinished, mode: 'boundary' }), args, 'replace', unfinished), /adjust_plan/);
});

test('review and revision require an active plan adopted by the current run', () => {
  const input = returned();
  const args = { tasks: [taskB], reason: 'New requirement', currentTask: 'replace' as const };
  const emptyCurrent = { ...input.state, plan: [] };
  const parked = { ...input.state, runId: 'earlier-run' };
  assert.throws(() => reviewCurrent({ ...input, state: parked }, { completed: true, reason: 'Verified.' }), /no task to review/);
  assert.equal(adjustPlan(input, args, 'revision', emptyCurrent).plan[0].id, workItemId(input.runId, 'revision'));
  for (const plan of [null, parked]) {
    assert.throws(() => adjustPlan(context({ state: plan ?? parked }), args, 'revision', plan), /no active plan/);
  }
});

test('Supervisor can record user-confirmed completion with no execution messages', () => {
  const initial = context();
  const state = submitWorkPlan(initial, { source: 'plan', tasks: [taskA, taskB] }, 'original', null);
  const input = context({ state, mode: 'boundary', userRequest: 'I inspected A myself. Continue with B.' });
  const reviewed = reviewCurrent(input, { completed: true, reason: 'The user inspected A.' });
  assert.deepEqual(reviewed.plan, [{ ...state.plan[0], status: 'completed' }, state.plan[1]]);
  assert.equal(reviewed.goal, state.goal);
  assert.deepEqual(input.messages, []);
});

test('replacing an item preserves its identity as superseded even without execution history', () => {
  const initial = context();
  const plan = submitWorkPlan(initial, { source: 'plan', tasks: [taskA, taskB] }, 'original', null);
  const replacement = { ...taskB, objective: 'Inspect the new repository.' };
  const revised = adjustPlan(initial, { tasks: [replacement], reason: 'Scope changed.', currentTask: 'replace' }, 'revise', plan);
  assert.deepEqual(revised.plan, [
    { ...plan.plan[0], status: 'superseded' },
    { ...replacement, id: workItemId(initial.runId, 'revise'), status: 'pending' },
  ]);
  const kept = adjustPlan(initial, { tasks: [taskA], reason: 'Clarify.', currentTask: 'keep' }, 'clarify', revised);
  assert.deepEqual(kept.plan, [revised.plan[0], { ...taskA, id: revised.plan[1].id, status: 'pending' }]);
});

test('Supervisor replays the original adjustment call with a checklist-only receipt', async () => {
  const input = returned();
  const args = { tasks: [taskB], reason: 'Use A evidence', currentTask: 'keep' as const, adjustedGoal: 'Inspect B only.' };
  const { result } = await probe(input, [control('adjust_plan', args, 'revise'), new AIMessage('Ready.')]);
  const [request, receipt] = result.messages;
  assert.ok(AIMessage.isInstance(request) && ToolMessage.isInstance(receipt));
  assert.deepEqual(parseSupervisorControl(request.tool_calls![0]), { name: 'adjust_plan', args });
  assert.equal(receipt.tool_call_id, request.tool_calls![0].id);
  assert.equal(result.runSupervisorState.goal, input.state.goal);
  assert.equal(result.runSupervisorState.adjustedGoal, args.adjustedGoal);
  const { model } = await probe({ ...input, state: result.runSupervisorState, messages: [...input.messages, ...result.messages] },
    [new AIMessage('Continue.')]);
  const [replayed, visible] = model.inputs[0].filter(message => message.id === request.id || message.id === receipt.id);
  assert.deepEqual(replayed.toDict(), request.toDict());
  assert.ok(ToolMessage.isInstance(visible));
  assert.equal(visible.tool_call_id, receipt.tool_call_id);
  assert.deepEqual(JSON.parse(visible.text), { plan: { runId: input.runId, plan: result.runSupervisorState.plan } });
  assert.deepEqual(JSON.parse(receipt.text), { plan: result.runSupervisorState });
});

test('review fails the run when a planned task has lost its goal', () => {
  const input = returned();
  assert.throws(() => reviewCurrent({ ...input, state: { ...input.state, goal: null } }, { completed: false, reason: 'Retry' }),
    /no goal/);
  assert.throws(() => reviewCurrent({ ...input, state: { runId: 'r1', goal: null, plan: [] } }, { completed: false, reason: 'Retry' }),
    /no task to review/, 'a missing plan stays a correctable decision');
});

test('work projection keeps the delegation call as the model produced it', () => {
  const input = returned();
  const request = control('delegate_capability', currentPlanWorkForFixture(input.state, 'Execute the current objective.'), 'native-call');
  const projected = supervisorWorkMessages(input, [request], true);
  const projectedCall = (projected[0] as AIMessage).tool_calls![0];
  assert.equal(projectedCall.id, 'native-call');
  assert.deepEqual(projectedCall.args, request.tool_calls![0].args);
  assert.equal(request.tool_calls![0].id, 'native-call');
  assert.equal(getAgentMessageMetadata(projected[0]).execution, undefined);
  assert.equal(queryAgentMessages(projected).main().select().messages.length, 1);
});

test('Root handoff preserves native arguments, call identity and reasoning metadata', () => {
  const input = returned();
  const args = currentPlanWorkForFixture(input.state, '  Verify A.\n');
  const raw = { id: 'native-call', type: 'function' as const, function: { name: 'delegate_capability', arguments: JSON.stringify(args) } };
  const request = control('delegate_capability', args, 'native-call');
  const call = { ...request.tool_calls![0], type: 'tool_call' as const };
  const reasoning = { type: 'reasoning' as const, reasoning: 'Keep signed thinking.', signature: 'signature' };
  const usage = { input_tokens: 10, output_tokens: 3, total_tokens: 13 };
  const original = new AIMessage({ ...request,
    content: [reasoning, call], response_metadata: { output_version: 'v1', model_provider: 'anthropic' }, usage_metadata: usage,
    additional_kwargs: { tool_calls: [raw], reasoning_content: 'reasoning kept with provider history' } });
  const canonical = original.toJSON();
  const [handoff] = delegationMessages(input, [original], 'native-call');
  assert.ok(AIMessage.isInstance(handoff));
  assert.deepEqual(handoff.tool_calls, [call]);
  assert.deepEqual(handoff.contentBlocks, [reasoning, call]);
  assert.deepEqual(handoff.response_metadata, original.response_metadata);
  assert.deepEqual(handoff.usage_metadata, usage);
  assert.equal(handoff.additional_kwargs.reasoning_content, original.additional_kwargs.reasoning_content);
  assert.equal(getAgentMessageMetadata(handoff).source, 'supervisor');
  assert.deepEqual(handoff.additional_kwargs.tool_calls, [raw]);
  const serialized = handoff.toJSON();
  assert.equal(serialized.type, 'constructor');
  assert.deepEqual(serialized.kwargs.tool_calls, [call]);
  assert.deepEqual(original.toJSON(), canonical);
});

test('Root handoff preserves the provider tool block and its streamed arguments', () => {
  const input = returned();
  const args = currentPlanWorkForFixture(input.state, 'Verify A.');
  const request = control('delegate_capability', args, 'native-call');
  const thinking = { type: 'thinking', thinking: 'Keep this thinking.', signature: 'signature', index: 0 };
  const original = new AIMessage({ ...request, response_metadata: { model_provider: 'anthropic' }, content: [
    thinking,
    { type: 'tool_use', id: 'native-call', name: 'delegate_capability', input: '', index: 1 },
    { type: 'input_json_delta', input: JSON.stringify(args), index: 1 },
  ] });
  const [handoff] = delegationMessages(input, [original], 'native-call');
  assert.ok(AIMessage.isInstance(handoff));
  assert.deepEqual(handoff.tool_calls, request.tool_calls);
  assert.deepEqual(handoff.content, original.content);
  const serialized = handoff.toJSON();
  assert.equal(serialized.type, 'constructor');
  assert.deepEqual(serialized.kwargs.content, original.content);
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
async function probe(input: Fixture, responses: AIMessage[]) {
  const model = new Model(responses);
  const result = await createRunSupervisorProbe({ model }).invoke({
    ...input, work: 'plan', inputId: `${input.mode}:input`, catalog,
    capabilityDisclosure: createCapabilityDisclosureState({ catalog }),
  });
  return { result, model };
}

test('submitting a plan preserves the independent item and uses the briefing from its delegation', async () => {
  const input = context();
  const item = { id: workItemId(input.runId, 'independent'), ...taskA };
  for (const lastSubmission of ['independent', 'plan'] as const) {
    const plan = control('submit_work', { source: 'plan', tasks: [taskA] }, 'plan');
    const independent = control('submit_work', { source: 'independent', ...taskA }, 'independent');
    const modelArgs = lastSubmission === 'plan' ? { briefing: '  Inspect A separately.\nKeep the source format.  ' } : {};
    const { result } = await probe(input, [
      ...(lastSubmission === 'independent' ? [plan, independent] : [independent, plan]),
      control('delegate_capability', modelArgs, 'execute'),
    ]);
    const handoff = result.messages.at(-1);
    assert.ok(AIMessage.isInstance(handoff));
    assert.deepEqual(handoff.tool_calls![0].args, modelArgs);
    assert.deepEqual(result.runPendingDelegation, { runId: input.runId,
      toolCallId: 'execute', item, briefing: modelArgs.briefing ?? '', goal: input.userRequest, origin: { source: 'independent' } });
    const history = queryAgentMessages(result.messages);
    const privateRecords = history.supervisor('r1').select().messages;
    const order = lastSubmission === 'independent' ? ['plan', 'independent'] : ['independent', 'plan'];
    assert.deepEqual(privateRecords.map(message => AIMessage.isInstance(message)
      ? message.tool_calls![0].id : (message as ToolMessage).tool_call_id), order.flatMap(id => [id, id]));
    const submitted = privateRecords.find(message => ToolMessage.isInstance(message) && message.tool_call_id === 'independent');
    assert.ok(submitted);
    assert.deepEqual(JSON.parse(submitted.text), item);
    assert.deepEqual(history.main().select().messages, [handoff]);
    assert.ok(result.work === 'plan');
    assert.equal(result.runSupervisorState.plan[0].id, workItemId('r1', 'plan'));
  }
});

test('native parent handoff carries updated plan and model briefing without a fake result', async () => {
  const input = returned();
  const briefing = 'Execute the current objective.';
  const work = currentPlanWorkForFixture(input.state, briefing);
  const { result, model } = await probe(input, [
    control('review_current', { completed: false, reason: 'Verify missing evidence' }, 'review'),
    control('delegate_capability', work, 'execute'),
  ]);
  assert.equal(model.inputs.length, 2);
  assert.deepEqual(planWorkForFixture(model.inputs[0], taskA, briefing), work);
  assert.deepEqual(planWorkForFixture(model.inputs[1], taskA, briefing), work);
  assert.deepEqual(result.runPendingDelegation?.item, { id: input.state.plan[0].id, ...taskA });
  assert.equal(result.runPendingDelegation?.briefing, briefing);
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
  const work = { briefing: 'Execute the current objective.' };
  const { result, model } = await probe(input, [
    control('review_current', { completed: true, reason: 'A verified' }, 'review'),
    control('adjust_plan', { tasks: [remaining], reason: 'Use A evidence', currentTask: 'keep' }, 'revise'),
    control('delegate_capability', work, 'execute'),
  ]);
  assert.ok(result.work === 'plan');
  const reviewed = [{ ...first, status: 'completed' }, superseded, second];
  assert.deepEqual(result.runSupervisorState.plan, [...reviewed.slice(0, 2), { ...second, ...remaining }]);
  assert.equal(result.runSupervisorState.goal, input.state.goal);
  for (const [name, id] of [['review_current', 'review'], ['adjust_plan', 'revise']]) {
    const plan = name === 'review_current' ? reviewed : result.runSupervisorState.plan;
    const receipt = result.messages.find(message => ToolMessage.isInstance(message) && message.tool_call_id === id);
    assert.ok(ToolMessage.isInstance(receipt));
    assert.equal(receipt.name, name);
    assert.deepEqual(JSON.parse(receipt.text), { plan: { ...result.runSupervisorState, plan } });
    const visible = model.inputs.at(-1)!.find(message => ToolMessage.isInstance(message) && message.tool_call_id === id);
    assert.ok(ToolMessage.isInstance(visible));
    assert.deepEqual(JSON.parse(visible.text), { plan: { runId: input.runId, plan } });
  }
  const dispatch = result.messages.at(-1);
  assert.ok(AIMessage.isInstance(dispatch));
  assert.deepEqual(dispatch.tool_calls?.[0].args, work);
  assert.deepEqual(result.runPendingDelegation?.item, { id: second.id, ...remaining });
  const nextRequest = model.inputs.at(-1)!;
  assert.deepEqual(planWorkForFixture(nextRequest, remaining, work.briefing), work);
  assert.deepEqual(planWorkForFixture(model.inputs[1], taskB, work.briefing), work);
  assert.ok(model.inputs.slice(1).every(messages => messages.every(message => !message.id?.startsWith('supervisor-progress:'))));
});

test('Supervisor rejects supplied selection fields and blank briefing before handing off the first pending item', async () => {
  const input = returned();
  const wrongCalls = [
    control('delegate_capability', { item: { id: input.state.plan[1].id, ...taskB } }, 'skipped-current'),
    control('delegate_capability', { goal: 'Unconfirmed goal' }, 'different-goal'),
    control('delegate_capability', { briefing: '   ' }, 'blank-briefing'),
  ];
  const { result, model } = await probe(input, [
    control('capability_details', { names: ['general'] }, 'details'), ...wrongCalls, control('delegate_capability', {}, 'current-item'),
  ]);
  const firstProgress = model.inputs[0].at(-1)!;
  assert.ok(firstProgress.id?.startsWith('supervisor-progress:'));
  assert.ok(firstProgress.text.includes(taskB.objective));
  for (const messages of model.inputs.slice(1)) {
    const progress = messages.filter(message => message.id === firstProgress.id);
    assert.equal(progress.length, 1);
    assert.deepEqual(planWorkForFixture(messages, taskA), {});
    assert.ok(!progress[0].text.includes(taskB.objective));
    assert.ok(!progress[0].text.includes(input.state.plan[0].id));
  }
  const errors = model.inputs.at(-1)!.filter((message): message is ToolMessage =>
    ToolMessage.isInstance(message) && message.status === 'error');
  assert.deepEqual(errors.map(message => message.tool_call_id), wrongCalls.map(message => message.tool_calls![0].id));
  const dispatch = result.messages.at(-1);
  assert.ok(AIMessage.isInstance(dispatch));
  assert.equal(dispatch.tool_calls![0].id, 'current-item');
  assert.deepEqual(dispatch.tool_calls![0].args, {});
  assert.deepEqual(result.runPendingDelegation?.item, { id: input.state.plan[0].id, ...taskA });
  assert.equal(result.runPendingDelegation?.briefing, '');
});

test('recovery feedback shows the active checklist and keeps both goals in Root', async () => {
  const input = returned();
  input.state.adjustedGoal = 'Only inspect the active branch.';
  const { result, model } = await probe(input, [
    control('submit_work', { source: 'plan', tasks: [taskB] }, 'conflicting-plan'), new AIMessage('Ready.'),
  ]);
  const findFeedback = (messages: readonly BaseMessage[]) => messages.find(m =>
    ToolMessage.isInstance(m) && m.tool_call_id === 'conflicting-plan');
  const raw = findFeedback(result.messages);
  const visible = findFeedback(model.inputs[1]);
  assert.ok(ToolMessage.isInstance(raw) && ToolMessage.isInstance(visible));
  assert.equal(visible.status, 'error');
  const feedback = JSON.parse(raw.text);
  assert.deepEqual(feedback.plan, input.state);
  assert.deepEqual(JSON.parse(visible.text), { ...feedback, plan: { runId: input.runId, plan: input.state.plan } });
});

test('a natural question commits the plan without dispatching it', async () => {
  const input = context();
  const { result, model } = await probe(input, [
    control('submit_work', { source: 'plan', tasks: [taskA] }, 'plan'), new AIMessage('Which destination?'),
  ]);
  assert.equal(supervisorReply(result), 'Which destination?');
  assert.ok(result.work === 'plan');
  assert.equal(result.runSupervisorState.plan[0].status, 'pending');
  assert.equal(result.runSupervisorState.goal, input.userRequest);
  const live = model.inputs[1].at(-1);
  assert.ok(ToolMessage.isInstance(live) && live.tool_call_id === 'plan');
  assert.equal(live.artifact, undefined);
  const { executionStatus, guidance, ...accepted } = JSON.parse(live.text);
  assert.equal(executionStatus, 'not_started');
  assert.ok(typeof guidance === 'string' && guidance.trim());
  assert.deepEqual(accepted, { plan: { runId: input.runId, plan: result.runSupervisorState.plan } });
  assert.equal(result.runPendingDelegation, null);
  const receipt = result.messages.find(message => ToolMessage.isInstance(message) && message.name === 'submit_work');
  assert.ok(receipt);
  assert.deepEqual(JSON.parse(receipt.text), { plan: result.runSupervisorState });
  assert.deepEqual(queryAgentMessages(result.messages).main().select().messages.map(m => m.text), ['Which destination?']);
});

test('correcting delegation arguments preserves the review conversation', async () => {
  const input = returned();
  const { result, model } = await probe(input, [
    control('review_current', { completed: false, reason: 'Verify missing evidence' }, 'review'),
    control('delegate_capability', { planItemId: 'invented' }, 'invalid'),
    control('delegate_capability', currentPlanWorkForFixture(input.state, 'Execute the current objective.'), 'corrected'),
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
  const input = returned();
  const call = { name: 'delegate_capability', args: currentPlanWorkForFixture(input.state, 'Execute the current objective.'),
    id: 'call-A', type: 'tool_call' as const };
  const streamed = new AIMessage({
    id: 'request:call-A', content: [{ type: 'reasoning', reasoning: 'think' }, { ...call }], tool_calls: [call],
    response_metadata: { output_version: 'v1' },
  });
  const [dispatch] = supervisorWorkMessages(input, [streamed], true) as AIMessage[];
  const rebuilt = new AIMessage({ ...dispatch });
  assert.deepEqual(rebuilt.tool_calls?.map((item) => item.id), ['call-A']);
});
