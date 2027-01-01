import { createDeliveryResult, withDeliveryCalls } from '../../testing/capabilityDelivery';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { createAgent, createMiddleware } from 'langchain';
import { z } from 'zod';
import { createSubagent } from '../../subagent/createSubagent';
import { createEntryGoal, markToolResultAttachment, setAgentMessageMetadata } from '../messages';
import { readCapabilityExecutionRecord } from './executionMessages';
import { createRunSupervisorAgent } from './runSupervisor/agent';
import { selectSupervisorMessages } from './messageViews';

import {
  prepareModelResponse,
  invokeOrchestratorModel,
  toolProtocolMiddleware,
} from './modelInvocation';

class RecordingModel extends BaseChatModel {
  readonly invocations: BaseMessage[][] = [];

  _llmType() {
    return 'model-invocation-recorder';
  }

  bindTools() {
    return this;
  }

  async _generate(messages: BaseMessage[]) {
    this.invocations.push(messages);
    const message = new AIMessage('done');
    return { generations: [{ message, text: message.text }] };
  }
}

function acceptedAnnounce() {
  return createDeliveryResult({
    id: 'accepted-1',
    workItemId: 'inspect-history',
    sourceLane: 'capability:explore',
    delegationId: 'delegation-accepted',
    runId: 'run-old',
    task: '检查历史实现',
    result: '历史实现已检查。',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
}

test('direct invocation keeps system ownership separate and projects Agent messages', async () => {
  const accepted = acceptedAnnounce();
  const systemMessage = new SystemMessage('SYSTEM');
  const model = new RecordingModel({});

  await invokeOrchestratorModel(model, {
    systemMessage,
    messages: withDeliveryCalls([new HumanMessage('继续。'), accepted]),
  });

  const invoked = model.invocations[0] ?? [];
  assert.equal(invoked[0], systemMessage);
  const request = invoked.find(message => AIMessage.isInstance(message) && message.tool_calls?.[0]?.id === accepted.tool_call_id);
  assert.ok(AIMessage.isInstance(request));
  assert.deepEqual(request.tool_calls?.[0].args, { item: 'inspect-history', briefing: 'Fixture plan' });
  const projected = invoked.find((message) => message.id === accepted.id);
  assert.ok(projected);
  assert.equal(projected, accepted);
  assert.ok(ToolMessage.isInstance(projected));
  const record = readCapabilityExecutionRecord(projected);
  assert.ok(record?.kind === 'executed');
  assert.partialDeepStrictEqual(record.execution, { workItemId: 'inspect-history', capability: 'explore', task: '检查历史实现' });
  assert.equal(JSON.parse(projected.text).delivery.text, '历史实现已检查。');

});

test('Supervisor keeps the replay scope and protocol order at the model boundary without rewriting Root', async () => {
  const runId = 'now';
  const goal = createEntryGoal(runId, 'Compare both findings.');
  const items = [1, 2].map(i => ({
    id: `q-${i}`, capability: 'general', objective: `Check ${i}`, status: 'pending' as const,
  }));
  const prior = withDeliveryCalls(items.map(item => createDeliveryResult({
    id: item.id, workItemId: item.id, sourceLane: 'capability:general', delegationId: `d-${item.id}`,
    runId: 'old', task: item.objective, result: `Finding ${item.id}`,
    createdAt: '2026-01-01T00:00:00Z',
  })));
  const messages = [
    ...prior,
    setAgentMessageMetadata(new HumanMessage({ id: 'user', content: 'Continue' }), { runId }),
    goal,
    new AIMessage({ id: 'reads', content: '', tool_calls: ['a', 'b'].map(id => ({ id, name: 'read', args: {} })) }),
    new ToolMessage({ id: 'first', tool_call_id: 'a', content: 'one' }),
    markToolResultAttachment(new HumanMessage({ id: 'attachment', content: 'linked data' }), 'a'),
    new ToolMessage({ id: 'second', tool_call_id: 'b', content: 'two' }),
    new AIMessage({ id: 'pending', content: '', tool_calls: [{ id: 'c', name: 'read', args: {} }] }),
  ];
  const before = JSON.stringify(messages);
  for (const adopted of [true, false]) {
    const input = {
      mode: 'boundary' as const, inputId: 'step', runId, messages,
      workQueue: { idPrefix: 'q', items: adopted ? [items[0]] : [] },
      catalog: { registryDigest: 'fixture', capabilityNames: ['general'], entries: [] },
      capabilityDisclosure: { registryDigest: 'fixture', disclosedCapabilityNames: [] },
    };
    const view = selectSupervisorMessages(input);
    const model = new RecordingModel({});
    await createRunSupervisorAgent({ model }).invoke(input);
    const [system, ...actual] = model.invocations[0];
    assert.ok(SystemMessage.isInstance(system));
    // Adoption of one item currently keeps both native pairs from its run.
    const oldIds = adopted ? ['request:q-1', 'q-1', 'request:q-2', 'q-2'] : ['q-1', 'q-2'];
    const currentIds = ['user', goal.id, 'reads', 'first', 'second', 'attachment'];
    assert.deepEqual(view.diagnostics.selectedMessageIds, [...oldIds, ...currentIds]);
    assert.deepEqual(actual.map(m => m.id), [
      ...oldIds, 'supervisor-context:now', ...currentIds, 'supervisor-progress:step',
    ]);
    for (const item of items) {
      const visible = actual.find(m => m.id === item.id)!;
      assert.equal(ToolMessage.isInstance(visible), adopted);
      assert.ok(visible.text.includes(`Finding ${item.id}`));
    }
    assert.equal(JSON.stringify(messages), before);
  }
});

test('direct invocation repairs invalid tool protocol before the model call', async () => {
  const danglingCall = new AIMessage({
    id: 'dangling-call',
    content: '',
    tool_calls: [{ id: 'call-1', name: 'inspect', args: {} }],
  });
  const orphanResult = new ToolMessage({
    id: 'orphan-result',
    content: 'orphan',
    tool_call_id: 'other-call',
  });
  const model = new RecordingModel({});

  await invokeOrchestratorModel(model, {
    systemMessage: new SystemMessage('SYSTEM'),
    messages: [
      new HumanMessage('继续。'),
      danglingCall,
      new AIMessage('intervening response'),
      orphanResult,
    ],
  });

  const invokedIds = (model.invocations[0] ?? []).map((message) => message.id);
  assert.equal(invokedIds.includes('dangling-call'), false);
  assert.equal(invokedIds.includes('orphan-result'), false);
});

test('Agent invocation applies after earlier middleware without mutating state', async () => {
  const call = new AIMessage({ id: 'call', content: '',
    tool_calls: [{ name: 'delegate_capability', id: 'execution', args: {
      item: 'queue-1', briefing: 'Inspect the change and return evidence.',
    } }] });
  const receipt = new ToolMessage({ id: 'receipt', name: 'delegate_capability',
    tool_call_id: 'execution', content: 'Execution evidence' });
  const orphan = new ToolMessage({ id: 'orphan', tool_call_id: 'missing', content: 'orphan' });
  const invocationInput = new HumanMessage({
    id: 'invocation-only',
    content: 'CURRENT_INVOCATION_INPUT',
  });
  const appendInvocationInput = createMiddleware({
    name: 'AppendInvocationInput',
    wrapModelCall: (request, handler) => handler({
      ...request,
      messages: [...request.messages, invocationInput, orphan],
    }),
  });
  const model = new RecordingModel({});
  const agent = createAgent({
    model,
    tools: [],
    middleware: [
      appendInvocationInput,
      toolProtocolMiddleware,
    ],
  });

  const result = await agent.invoke({
    messages: [new HumanMessage('继续。'), call, receipt],
  });

  const invoked = model.invocations[0] ?? [];
  assert.equal(invoked.find((message) => message.id === call.id), call);
  assert.equal(invoked.find((message) => message.id === receipt.id), receipt);
  assert.equal(invoked.includes(orphan), false);
  assert.equal(invoked.at(-1), invocationInput);
  assert.equal(result.messages.includes(call), true);
  assert.equal(result.messages.includes(receipt), true);
  assert.equal(result.messages.includes(invocationInput), false);
});

test('parallel native file results and an unrelated tool retain linkage under production middleware', async () => {
  class ParallelAttachmentModel extends RecordingModel {
    async _generate(messages: BaseMessage[]) {
      this.invocations.push(messages);
      const message = this.invocations.length === 1 ? new AIMessage({ id: 'parallel-calls', content: '', tool_calls: [
        { id: 'file-a', name: 'read_file', args: { path: 'a.pdf' } },
        { id: 'file-b', name: 'read_file', args: { path: 'b.pdf' } },
        { id: 'inspect', name: 'inspect', args: {} },
      ] }) : new AIMessage('Both files inspected.');
      return { generations: [{ message, text: message.text }] };
    }
  }
  const readFile = tool(({ path }: { path: string }, runtime: ToolRuntime) => new Command({ update: { messages: [
    new ToolMessage({ id: `receipt:${runtime.toolCallId}`, tool_call_id: runtime.toolCallId!, content: path }),
    markToolResultAttachment(new HumanMessage({ id: `attachment:${runtime.toolCallId}`, content: [
      { type: 'file', mimeType: 'application/pdf', data: Buffer.from(path).toString('base64') },
    ], response_metadata: { output_version: 'v1' } }), runtime.toolCallId!),
  ] } }), { name: 'read_file', description: 'Read a native PDF.', schema: z.object({ path: z.string() }) });
  const inspect = tool(() => 'Independent evidence.', { name: 'inspect', description: 'Inspect.', schema: z.object({}) });
  const model = new ParallelAttachmentModel({});
  const result = await createSubagent({ model, tools: [readFile, inspect],
    messages: [new HumanMessage({ id: 'user', content: 'Inspect two PDFs and other evidence.' })], promptSections: [],
  });

  assert.equal(model.invocations.length, 2);
  const projection = model.invocations[1].filter(message => message._getType() !== 'system');
  assert.deepEqual(projection.map(message => message._getType()), ['human', 'ai', 'tool', 'tool', 'tool', 'human', 'human']);
  assert.deepEqual(projection.filter(ToolMessage.isInstance).map(message => message.tool_call_id), ['file-a', 'file-b', 'inspect']);
  assert.deepEqual(projection.filter(HumanMessage.isInstance).slice(1).map(message => message.id), ['attachment:file-a', 'attachment:file-b']);
  // Native Commands stay interleaved in canonical state; only the request is reordered.
  assert.deepEqual(result.messages.slice(0, -1).map(message => message._getType()),
    ['human', 'ai', 'tool', 'human', 'tool', 'human', 'tool']);
  for (const message of result.messages.slice(0, -1)) {
    assert.deepEqual(projection.find(projected => projected.id === message.id)?.toDict(), message.toDict());
  }
});

test('same-batch validation precedes the existing history guard', () => {
  const unique = new AIMessage({ content: '', tool_calls: [{ id: 'call-A', name: 'read', args: {} }] });
  assert.equal(prepareModelResponse(unique, []), unique);

  const history = [new AIMessage({ content: '', tool_calls: [{ id: 'functions.read:0', name: 'read', args: {} }] })];
  const repeated = new AIMessage({ content: '', tool_calls: [
    { id: 'functions.read:0', name: 'read', args: { path: 'a' } },
    { id: '', name: 'read', args: { path: 'b' } },
    { id: 'call-B', name: 'read', args: { path: 'c' } },
    { id: 'call-B', name: 'read', args: { path: 'c' } },
  ] });
  const ids = prepareModelResponse(repeated, history).tool_calls!.map((call) => call.id!);
  assert.equal(ids.length, 3);
  assert.equal(new Set([...ids, 'functions.read:0']).size, 4);
  assert.equal(ids[2], 'call-B');

  const conflict = new AIMessage({ content: '', tool_calls: [
    ...repeated.tool_calls!.slice(0, 3),
    { id: 'call-B', name: 'read', args: { path: 'd' } },
  ] });
  assert.throws(() => prepareModelResponse(conflict, history), { name: 'ToolCallProtocolError' });
});

test('a streamed response keeps one copy of each call after its ID is settled', () => {
  const call = { id: 'functions.plan_request:0', name: 'plan_request', args: { goal: 'x' } };
  const streamed = new AIMessage({
    content: [{ type: 'reasoning', reasoning: 'think' }, { type: 'tool_call', ...call }],
    tool_calls: [call],
    additional_kwargs: { tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: '{"goal":"x"}' } }] },
    response_metadata: { output_version: 'v1' },
  });
  const settled = prepareModelResponse(streamed, [new AIMessage({ content: '', tool_calls: [call] })]);
  const rebuilt = new AIMessage({ ...settled });
  assert.equal(rebuilt.tool_calls?.length, 1);
  assert.notEqual(rebuilt.tool_calls![0].id, call.id);
  assert.deepEqual((rebuilt.content as Array<{ type: string; id?: string }>).map((block) => [block.type, block.id]),
    [['reasoning', undefined], ['tool_call', rebuilt.tool_calls![0].id]]);
  assert.equal((rebuilt.additional_kwargs.tool_calls as Array<{ id: string }>)[0].id, rebuilt.tool_calls![0].id);
});


test('native tool_use IDs stay paired after a provider reuses a history ID', () => {
  const call = { id: 'toolu_reused', name: 'lookup', args: { query: 'hello' } };
  const response = new AIMessage({
    content: [{ type: 'text', text: 'Looking up' }, { type: 'tool_use', id: call.id, name: call.name, input: call.args }],
    tool_calls: [call],
  });
  const settled = prepareModelResponse(response, [response]);
  assert.notEqual(settled.tool_calls![0].id, call.id);
  const blocks = settled.content as Array<{ type: string; id?: string; input?: unknown }>;
  assert.equal(blocks[1].id, settled.tool_calls![0].id);
  assert.deepEqual(blocks[1].input, call.args);
  assert.equal(blocks[0].type, 'text');
  assert.equal((response.content as Array<{ id?: string }>)[1].id, call.id);
});
