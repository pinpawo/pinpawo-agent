import test from 'node:test';
import assert from 'node:assert/strict';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { Annotation, END, GraphInterrupt, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { ENTRY_ROUTING_LANE, setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import type { AgentRuntimeEvent } from '@pinpawo/agent-session';
import type { StreamToolsPayload } from '../agent/agentStreamEvents';
import { readTuiCheckpointMessages } from '../conversation/transcriptProjection';
import { consumeRootStream, rootStreamModes, type RootGraphChunk, type RootStreamResult } from './rootStreamEventAdapter';

async function observe(chunks: AsyncIterable<RootGraphChunk>) {
  const events: AgentRuntimeEvent[] = [];
  const tools: StreamToolsPayload[] = [];
  const result: RootStreamResult = { messages: [], visibleReply: null, interrupts: null };
  await consumeRootStream(chunks, {
    requestId: 'req', isCurrent: () => true, emitEvent: (event) => events.push(event),
    projectToolEvent: (event) => { tools.push(event); }, onPlan: () => {},
  }, result);
  return { events, tools, result };
}

test('committed Supervisor reply publishes once with its identity while private streams and old history stay hidden', async () => {
  const state = Annotation.Root({ ...MessagesAnnotation.spec, runId: Annotation<string>() });
  const graph = new StateGraph(state)
    .addNode('runSupervisor', async (input, config) => {
      const privateWork = await new FakeListChatModel({ responses: ['private deliberation'] }).invoke(input.messages, config);
      return { messages: [
        setAgentMessageMetadata(privateWork, { runId: 'current', lane: 'supervisor' }),
        setAgentMessageMetadata(new AIMessage({ id: 'final-reply', content: 'Ready to publish.' }), { runId: 'current' }),
      ] };
    })
    .addNode('settled', () => ({}))
    .addEdge(START, 'runSupervisor').addEdge('runSupervisor', 'settled').addEdge('settled', END).compile();
  const run = await graph.stream({ runId: 'current', messages: [
    setAgentMessageMetadata(new AIMessage({ id: 'old-reply', content: 'Ready to publish.' }), { runId: 'current' }),
    new HumanMessage('Proceed'),
  ] }, { streamMode: [...rootStreamModes], subgraphs: true });
  const { events } = await observe(run);
  assert.deepEqual(events.filter(e => e.type === 'message.delta'), [
    { type: 'message.delta', requestId: 'req', role: 'assistant', messageId: 'final-reply', text: 'Ready to publish.' },
  ]);
  assert.equal(events.some(e => e.type === 'subagent.message.completed'), false);
});

test('main tool calls reach the conversation as messages and settle, including calls open when a run resumes', async () => {
  const call = (id: string) => setAgentMessageMetadata(new AIMessage({ id, content: id === 'new' ? 'Looking it up.' : '',
    tool_calls: [{ name: 'lookup', id: `call:${id}`, type: 'tool_call', args: { q: id } }] }), { runId: 'current' });
  const result = (id: string, error?: string) => setAgentMessageMetadata(new ToolMessage({
    tool_call_id: `call:${id}`, content: error ?? 'ok', status: error ? 'error' : 'success',
  }), { runId: 'current' });
  const state = Annotation.Root({ ...MessagesAnnotation.spec, runId: Annotation<string>() });
  const graph = new StateGraph(state)
    .addNode('runSupervisor', () => ({ messages: [result('open'), call('new')] }))
    // A failed result keeps what the tool said, which is the reason.
    .addNode('capability', () => ({ messages: [result('new', 'No plan item to run.')] }))
    .addEdge(START, 'runSupervisor').addEdge('runSupervisor', 'capability').addEdge('capability', END).compile();
  const run = await graph.stream({ runId: 'current', messages: [
    new HumanMessage('Proceed'), call('done'), result('done'), call('open'),
  ] }, { streamMode: [...rootStreamModes], subgraphs: true });
  const { events } = await observe(run);
  // A call ends before the message after it begins, even when one snapshot carries both.
  assert.deepEqual(events.filter(e => e.type === 'message.tool_calls' || e.type === 'tool_call.settled'), [
    { type: 'tool_call.settled', requestId: 'req', messageId: 'open', callId: 'call:open', status: 'completed' },
    { type: 'message.tool_calls', requestId: 'req', messageId: 'new', text: 'Looking it up.',
      toolCalls: [{ id: 'call:new', name: 'lookup', args: { q: 'new' } }] },
    { type: 'tool_call.settled', requestId: 'req', messageId: 'new', callId: 'call:new', status: 'failed', error: 'No plan item to run.' },
  ]);
});

test('live and reloaded calls ignore same-ID receipts from other runs, lanes and synthetic records', async () => {
  const request = setAgentMessageMetadata(new AIMessage({ id: 'request', content: '',
    tool_calls: [{ name: 'lookup', id: 'reused', args: {} }],
  }), { runId: 'current' });
  const unrelated = [
    { runId: 'previous' }, { runId: 'current', lane: ENTRY_ROUTING_LANE },
    { runId: 'current', lane: 'supervisor' }, { runId: 'current', lane: 'capability:lookup' },
    { runId: 'current', lane: 'evidence' }, { runId: 'current', synthetic: true },
  ].map(metadata => setAgentMessageMetadata(new ToolMessage({
    tool_call_id: 'reused', status: 'error', content: 'unrelated',
  }), metadata));
  const receipt = setAgentMessageMetadata(new ToolMessage({
    tool_call_id: 'reused', content: 'ok',
  }), { runId: 'current' });
  async function* chunks(): AsyncGenerator<RootGraphChunk> {
    yield [[], 'values', { runId: 'current', messages: [] }];
    yield [[], 'updates', { runSupervisor: { messages: [request] } }];
    yield [[], 'updates', { capability: { messages: [...unrelated, receipt] } }];
  }
  const { events } = await observe(chunks());
  assert.deepEqual(events.filter(e => e.type === 'tool_call.settled'), [{
    type: 'tool_call.settled', requestId: 'req', messageId: 'request', callId: 'reused', status: 'completed',
  }]);
  const saved = readTuiCheckpointMessages([request, ...unrelated, receipt]);
  assert.deepEqual(saved.map(m => [m.id, m.toolCalls?.[0].status]), [['request', 'completed']]);
});

test('Capability progress uses committed child messages and native tool events', async () => {
  const child = ['capability:first', 'worker-0123456789abcdef01234567:one'];
  const worker = ['capability:second', 'worker-0123456789abcdef01234567:two'];
  const toolkit = [...child, 'tools:step'];
  const workerTools = [...worker, 'tools:step'];
  const previous = new AIMessage({ id: 'old-child', content: 'Previous output' });
  const first = new AIMessage({ id: 'first-child', content: [
    { type: 'reasoning', reasoning: 'Private thought' }, { type: 'text', text: 'Observed.' },
  ] });
  const second = new AIMessage({ id: 'second-child', content: 'Observed.' });
  const operation = { toolCallId: 'probe-1', name: 'probe' };
  const pause = new GraphInterrupt([{ id: 'approval', value: { kind: 'review' } }]);
  async function* chunks(): AsyncGenerator<RootGraphChunk> {
    yield [child, 'tools', { event: 'on_tool_start', name: 'delegate_capability' }];
    yield [toolkit, 'tools', { event: 'on_tool_start', ...operation }];
    yield [child, 'updates', { model_request: { messages: [first] } }];
    yield [child, 'updates', { middleware: { messages: [previous, first] } }];
    yield [worker, 'updates', { tools: { messages: [previous] } }];
    yield [worker, 'values', { messages: [previous] }];
    yield [worker, 'updates', { model_request: { messages: [previous] }, __metadata__: { cached: true } }];
    for (const other of [toolkit, workerTools, [...workerTools, 'nested:step'], [worker[0]],
      [worker[0], 'worker-private:step'], ['runSupervisor:root', worker[1]]]) {
      yield [other, 'updates', { model_request: { messages: [previous] } }];
    }
    for (const other of [worker, [worker[0], 'tools:private'], [worker[0], 'worker-private:step', 'tools:step'],
      [...worker, 'model_request:step'], ['runSupervisor:root', worker[1], 'tools:step']]) {
      yield [other, 'tools', { event: 'on_tool_end', name: 'internal' }];
    }
    yield [toolkit, 'tools', { event: 'on_tool_end', ...operation, output: 'ok' }];
    yield [workerTools, 'tools', { event: 'on_tool_start', ...operation }];
    yield [[...workerTools, 'toolkit:child', 'tools:lookup'], 'tools',
      { event: 'on_tool_end', name: 'nested_lookup', toolCallId: 'lookup-1', output: 'ok' }];
    yield [worker, 'updates', { model_request: { messages: [second] } }];
    yield [workerTools, 'tools', { event: 'on_tool_error', ...operation, error: new Error('ordinary failure') }];
    yield [workerTools, 'tools', { event: 'on_tool_error', ...operation, error: pause }];
    yield [child, 'updates', { __interrupt__: pause.interrupts }];
    yield [[], 'updates', { __interrupt__: pause.interrupts }];
    yield [[], 'updates', { __interrupt__: [{ id: 'other-worker' }] }];
  }
  const { events, tools, result } = await observe(chunks());
  assert.deepEqual(tools.map(e => [e.event, e.name]), [
    ['on_tool_start', 'probe'], ['on_tool_end', 'probe'], ['on_tool_start', 'probe'],
    ['on_tool_end', 'nested_lookup'], ['on_tool_error', 'probe'],
  ]);
  assert.deepEqual(events.map(e => e.type === 'subagent.message.completed' ? [e.namespace, e.messageId, e.text] : e),
    [[child, 'first-child', 'Observed.'], [worker, 'second-child', 'Observed.']]);
  assert.deepEqual(result.interrupts, [...pause.interrupts, { id: 'other-worker' }]);
});

test('tool progress uses the Session event sink and superseded turns drain without publishing', async () => {
  const events: AgentRuntimeEvent[] = [];
  let current = true;
  let drained = false;
  let projectedTools = 0;
  const namespace = ['capability:invocation', 'worker-0123456789abcdef01234567:one', 'tools:step'];
  async function* chunks(): AsyncGenerator<RootGraphChunk> {
    yield [namespace, 'tools', { event: 'on_tool_start', name: 'probe' }];
    current = false;
    yield [namespace, 'tools', { event: 'on_tool_end', name: 'probe' }];
    drained = true;
  }
  await consumeRootStream(chunks(), {
    requestId: 'req',
    isCurrent: () => current,
    emitEvent: (event) => events.push(event),
    projectToolEvent: () => {
      projectedTools++;
      return { type: 'operation', requestId: 'req', phase: 'started', operation: { kind: 'probe' } };
    },
    onPlan: () => {},
  }, { messages: [], visibleReply: null, interrupts: null });
  assert.deepEqual(events, [
    { type: 'operation', requestId: 'req', phase: 'started', operation: { kind: 'probe' } },
  ]);
  assert.equal(projectedTools, 1);
  assert.equal(drained, true);
});
