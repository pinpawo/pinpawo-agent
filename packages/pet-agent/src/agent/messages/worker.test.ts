import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, RemoveMessage, ToolMessage } from '@langchain/core/messages';
import { Overwrite, START, StateGraph, StateSchema } from '@langchain/langgraph';
import { getAgentMessageDelegationScope, setAgentMessageDelegationScope } from './metadata';
import { collectWorkerEvidence } from './evidence';
import { workerMessages } from './worker';

test('initial model inputs stay out of Worker output across edits and removals', async () => {
  const scope = { lane: 'capability:general' as const, runId: 'run', delegationId: 'current' };
  const root = new HumanMessage({ id: 'user', content: 'New request' });
  const briefing = new HumanMessage({ id: 'briefing', content: 'Continue' });
  const output = new AIMessage({ id: 'work', content: 'New reply' });
  const graph = new StateGraph(new StateSchema({ messages: workerMessages(scope) }))
    .addNode('worker', () => ({ messages: [
      new HumanMessage({ id: root.id, content: 'Revised request' }),
      new RemoveMessage({ id: briefing.id! }), output,
    ] }))
    .addEdge(START, 'worker').compile();
  const result = await graph.invoke({ messages: new Overwrite([root, briefing]) });
  assert.deepEqual(result.messages.map(message => [message.text, getAgentMessageDelegationScope(message)]), [
    ['Revised request', null], ['New reply', scope],
  ]);
  assert.equal(getAgentMessageDelegationScope(output), null);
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
