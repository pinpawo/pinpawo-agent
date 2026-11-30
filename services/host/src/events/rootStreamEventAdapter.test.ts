import test from 'node:test';
import assert from 'node:assert/strict';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { Annotation, END, GraphInterrupt, MessagesAnnotation, START, StateGraph } from '@langchain/langgraph';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { adaptRootStream, rootStreamModes, type RootGraphChunk, type RootStreamChatEvent } from './rootStreamEventAdapter';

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
  const events: RootStreamChatEvent[] = [];
  for await (const event of adaptRootStream(run)) events.push(event);
  assert.deepEqual(events.filter(e => e.type === 'assistant.delta'), [
    { type: 'assistant.delta', messageId: 'final-reply', text: 'Ready to publish.' },
  ]);
  assert.equal(events.some(e => e.type === 'subagent.message'), false);
});

test('main tool calls reach the conversation as messages and settle, including calls open when a run resumes', async () => {
  const call = (id: string) => setAgentMessageMetadata(new AIMessage({ id, content: id === 'new' ? 'Looking it up.' : '',
    tool_calls: [{ name: 'lookup', id: `call:${id}`, type: 'tool_call', args: { q: id } }] }), { runId: 'current' });
  const result = (id: string) => new ToolMessage({ tool_call_id: `call:${id}`, content: 'ok' });
  const state = Annotation.Root({ ...MessagesAnnotation.spec, runId: Annotation<string>() });
  const graph = new StateGraph(state)
    .addNode('runSupervisor', () => ({ messages: [result('open'), call('new')] }))
    // A failed result keeps what the tool said, which is the reason.
    .addNode('capability', () => ({ messages: [new ToolMessage({ tool_call_id: 'call:new', content: 'No plan item to run.', status: 'error' })] }))
    .addEdge(START, 'runSupervisor').addEdge('runSupervisor', 'capability').addEdge('capability', END).compile();
  const run = await graph.stream({ runId: 'current', messages: [
    new HumanMessage('Proceed'), call('done'), result('done'), call('open'),
  ] }, { streamMode: [...rootStreamModes], subgraphs: true });
  const events: RootStreamChatEvent[] = [];
  for await (const event of adaptRootStream(run)) events.push(event);
  // A call ends before the message after it begins, even when one snapshot carries both.
  assert.deepEqual(events.filter(e => e.type === 'tool_calls.message' || e.type === 'tool_call.settled'), [
    { type: 'tool_call.settled', messageId: 'open', callId: 'call:open', status: 'completed' },
    { type: 'tool_calls.message', messageId: 'new', text: 'Looking it up.',
      toolCalls: [{ id: 'call:new', name: 'lookup', args: { q: 'new' } }] },
    { type: 'tool_call.settled', messageId: 'new', callId: 'call:new', status: 'failed', error: 'No plan item to run.' },
  ]);

});


test('Capability progress uses committed child messages and native tool events', async () => {
  const child = ['capability:invocation'];
  const toolkit = [...child, 'tools:step'];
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
    yield [child, 'updates', { model_request: { messages: [previous] }, __metadata__: { cached: true } }];
    yield [['runSupervisor:root', 'tools:private'], 'tools', { event: 'on_tool_end', name: 'internal' }];
    yield [toolkit, 'tools', { event: 'on_tool_end', ...operation, output: 'ok' }];
    yield [child, 'updates', { model_request: { messages: [second] } }];
    yield [toolkit, 'tools', { event: 'on_tool_error', ...operation, error: new Error('ordinary failure') }];
    yield [toolkit, 'tools', { event: 'on_tool_error', ...operation, error: pause }];
    yield [child, 'updates', { __interrupt__: pause.interrupts }];
    yield [[], 'updates', { __interrupt__: pause.interrupts }];
  }
  const events: RootStreamChatEvent[] = [];
  for await (const event of adaptRootStream(chunks())) events.push(event);
  assert.deepEqual(events.filter(e => e.type === 'tool').map(e => e.data.event),
    ['on_tool_start', 'on_tool_end', 'on_tool_error']);
  assert.deepEqual(events.filter(e => e.type === 'subagent.message').map(e => [e.messageId, e.text]),
    [['first-child', 'Observed.'], ['second-child', 'Observed.']]);
  assert.equal(events.filter(e => e.type === 'interrupt').length, 1);
});
