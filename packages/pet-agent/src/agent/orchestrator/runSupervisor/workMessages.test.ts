import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { getAgentMessageMetadata, setAgentMessageMetadata, queryAgentMessages } from '../../messages';
import { delegationMessages } from './tools/delegateCapabilityTool';
import { delegateCapabilitySchema } from './protocol';
import { executionForFixture } from './testingExecution';

import type { RunSupervisorState } from './state';
import { identity } from './controlContext';
import { supervisorWorkMessages } from './workMessages';
import { previousSupervisorWork } from '../messageViews/retention';
import { createCapabilityExecutionMessage, readCapabilityExecutions, type CapabilityExecutionRecord } from '../executionMessages';
import { createRunSupervisorProbe, currentPlanWorkForFixture } from './testing';
import { createCapabilityCatalog } from './capabilityCatalog';
import { createCapabilityDisclosureState } from './capabilityDisclosure';
import { compileAgentRegistry } from '../registry';
import { defineInstructionDocument } from '../../../types/capability';

const taskA = { capability: 'general', objective: 'Inspect A.' };
type Fixture = { state: RunSupervisorState; messages: BaseMessage[]; runId: string; userRequest: string; mode: 'entry' | 'boundary' };
function buildFixtureExecution(input: Fixture, briefing: string, id: string) {
  const task = input.state.plan[0];
  assert.ok(task);
  const { id: workItemId, capability, objective } = task;
  return executionForFixture({ item: { id: workItemId, capability, objective }, briefing,
    goal: input.userRequest }, input.runId, id);
}
function context(overrides: Partial<Fixture> = {}): Fixture {
  return { state: { runId: null, goal: null, plan: [] }, runId: 'r1', userRequest: 'Inspect the project.',
    mode: 'entry', messages: [], ...overrides };
}
function control(name: string, args: Record<string, unknown>, id: string) {
  return new AIMessage({ id: `request:${id}`, content: '', tool_calls: [{ name, args, id, type: 'tool_call' }] });
}
function dispatchResult(input: Fixture, id = 'execute-first') {
  const work = currentPlanWorkForFixture(input.state, 'Execute the current objective.');
  return { runSupervisorState: input.state, messages: delegationMessages(input.runId, [control('delegate_capability', work, id)], id) };
}
function resultFor(input: Fixture, dispatch: AIMessage) {
  const [call] = dispatch.tool_calls!;
  const goal = input.userRequest;
  const execution = buildFixtureExecution(input, delegateCapabilitySchema.parse(call.args).briefing ?? '', call.id!);
  const metadata = getAgentMessageMetadata(dispatch);
  return createCapabilityExecutionMessage({ callId: call.id!, goal, execution, metadata,
    result: { status: 'returned', delivery: {
      id: 'delivery', task: execution.task, text: 'Verified execution evidence.', scope: {
        runId: metadata.runId as string, delegationId: execution.delegationId, lane: `capability:${execution.capability}`,
      },
    } } });
}
function returned() {
  const initial = context();
  const input = context({ state: { runId: initial.runId, goal: initial.userRequest, idPrefix: 'q',
    plan: [{ ...taskA, id: 'q-1', status: 'pending' }] } });
  const dispatch = dispatchResult(input).messages[0] as AIMessage;
  return { ...input, mode: 'boundary' as const, messages: [dispatch, resultFor(input, dispatch)] };
}

test('only successful paired controls preceding settled work make a historical dispatch replayable', () => {
  const run = returned();
  const pair = (name: string, id: string, status: 'success' | 'error' = 'success') =>
    supervisorWorkMessages(run.runId, [
      control(name, id === 'plan' ? { add: [taskA] } : { complete: ['q-1'] }, id),
      new ToolMessage({ name, tool_call_id: id, status, content: id }),
    ]);
  const submit = pair('update_plan', 'plan');
  const review = pair('update_plan', 'review');
  const noise = [...pair('capability_details', 'discovery'), ...pair('delegate_capability', 'early', 'error'),
    ...pair('update_plan', 'bad', 'error'), ...pair('unknown', 'other')];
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
  const failure = createCapabilityExecutionMessage({ callId: dispatch.tool_calls![0].id!, goal: first.userRequest,
    execution: buildFixtureExecution(first, 'Execute the current objective.', dispatch.tool_calls![0].id!),
    result: { status: 'missing_deliverable', delivery: null }, metadata: getAgentMessageMetadata(dispatch) });
  const input = { ...first, messages: [...first.messages, ...retry.messages, failure] };
  const facts = readCapabilityExecutions(input.messages);
  assert.deepEqual(facts.map(item => item.result.status), ['returned', 'missing_deliverable']);
  assert.equal(input.state.plan[0].status, 'pending');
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

test('work projection keeps the delegation call as the model produced it', () => {
  const input = returned();
  const request = control('delegate_capability', currentPlanWorkForFixture(input.state, 'Execute the current objective.'), 'native-call');
  const projected = supervisorWorkMessages(input.runId, [request], true);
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
  const [handoff] = delegationMessages(input.runId, [original], 'native-call');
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
  const [handoff] = delegationMessages(input.runId, [original], 'native-call');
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
    ...input, inputId: `${input.mode}:input`, catalog,
    capabilityDisclosure: createCapabilityDisclosureState({ catalog }),
  });
  return { result, model };
}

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
  const [dispatch] = supervisorWorkMessages(input.runId, [streamed], true) as AIMessage[];
  const rebuilt = new AIMessage({ ...dispatch });
  assert.deepEqual(rebuilt.tool_calls?.map((item) => item.id), ['call-A']);
});
