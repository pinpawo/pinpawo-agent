import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, RemoveMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver, Overwrite, START, StateGraph, StateSchema } from '@langchain/langgraph';
import { getAgentMessageDelegationScope, setAgentMessageDelegationScope } from './metadata';
import { collectWorkerEvidence } from './evidence';
import { selectWorkerHistory } from '../orchestrator/messageViews';
import { workerMessages } from './worker';

test('a Worker fork accepts reused Root IDs and preserves ownership across edits and removals', async () => {
  const scope = { lane: 'capability:general' as const, runId: 'run', delegationId: 'current' };
  const prior = { ...scope, delegationId: 'previous' };
  const root = new HumanMessage({ id: 'shared', content: 'New request' });
  const briefing = new HumanMessage({ id: 'briefing', content: 'Continue' });
  const old = setAgentMessageDelegationScope(new AIMessage({ id: 'shared', content: 'Old reply' }), prior);
  const work = setAgentMessageDelegationScope(new AIMessage({ id: 'work', content: 'Old work' }), prior);
  const graph = new StateGraph(new StateSchema({ messages: workerMessages(scope) }))
    .addNode('worker', () => ({})).addEdge(START, 'worker')
    .compile({ checkpointer: new MemorySaver() });
  const config = { configurable: { thread_id: 'worker' } };
  await graph.invoke({ messages: new Overwrite([old, work]) }, config);
  const previous = await graph.getState(config);
  const branch = await graph.updateState(previous.config, { messages: new Overwrite([root, work, briefing]) }, START);
  const inherited = await graph.invoke(null, branch);
  assert.deepEqual(inherited.messages.map(getAgentMessageDelegationScope), [null, prior, null]);
  assert.deepEqual(selectWorkerHistory(inherited.messages, scope.lane).map(message => message.id), ['work']);

  const edited = await graph.invoke({ messages: [
    new HumanMessage({ id: root.id, content: 'Revised request' }),
    new AIMessage({ id: work.id, content: 'Corrected' }),
  ] }, config);
  assert.deepEqual(edited.messages.map(message => [message.text, getAgentMessageDelegationScope(message)]), [
    ['Revised request', null], ['Corrected', prior], [briefing.text, null],
  ]);
  const removed = await graph.invoke({ messages: [new RemoveMessage({ id: 'work' })] }, config);
  assert.deepEqual(removed.messages.map(message => message.id), [root.id, briefing.id]);
  const output = new AIMessage({ id: 'work', content: 'New reply' });
  const added = await graph.invoke({ messages: [output] }, config);
  assert.deepEqual(getAgentMessageDelegationScope(added.messages.at(-1)!), scope);
  assert.equal(getAgentMessageDelegationScope(output), null);
  assert.deepEqual(selectWorkerHistory(added.messages, scope.lane).map(message => message.id), ['work']);
});

test('a resumed Worker publishes a replaced receipt only with its original delegation', () => {
  const scope = { lane: 'capability:general' as const, runId: 'run', delegationId: 'current' };
  const reducer = (delegationId: string) => workerMessages({ ...scope, delegationId }).reducer;
  const note = (id: string) => new AIMessage({
    id, content: 'Checking ' + id, tool_calls: [{ id: 'reused', name: 'inspect', args: {} }],
  });
  const receipt = (id: string, content: string) =>
    new ToolMessage({ id, name: 'inspect', tool_call_id: 'reused', content });
  const original = reducer('previous')([], [note('first'), receipt('one', 'First')]);
  const pending = reducer('current')(original, [note('second')]);
  const resumed = reducer('current')(pending, [receipt('one', 'Corrected'), receipt('two', 'Second')]);
  const results = (delegationId: string) => collectWorkerEvidence(resumed, { ...scope, delegationId })
    .filter(ToolMessage.isInstance).map(message => [message.id, message.text]);
  assert.deepEqual(results('previous'), [['one', 'Corrected']]);
  assert.deepEqual(results('current'), [['two', 'Second']]);
});
