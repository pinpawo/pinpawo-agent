import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, RemoveMessage, ToolMessage } from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { getAgentMessageDelegationScope, setAgentMessageDelegationScope } from '../agent/messages';
import { collectWorkerEvidence } from '../agent/messages/evidence';
import { selectWorkerMessages } from '../agent/orchestrator/messageViews';
import { createDelegationContinuation } from './continuation';

test('Worker delegation follows native replacements, removals and new Root input with a reused ID', () => {
  const scope = { lane: 'capability:general' as const, runId: 'run', delegationId: 'current' };
  const prior = { ...scope, delegationId: 'previous' };
  const root = new HumanMessage({ id: 'shared', content: 'New request' });
  const briefing = new HumanMessage({ id: 'briefing', content: 'Continue' });
  const inputIds = new Set([root.id!, briefing.id!]);
  const continuation = createDelegationContinuation({
    model: new FakeToolCallingModel({ toolCalls: [] }), tools: [], promptSections: [],
    messages: [root, briefing],
    continuation: { scope, modelHistory: [root], briefing, readDeliverableUris: () => [] },
  }, inputIds, () => true)!;
  const merge = continuation.stateSchema.fields.messages.reducer;
  const inherited = merge([
    setAgentMessageDelegationScope(new AIMessage({ id: 'shared', content: 'Old reply' }), prior),
    setAgentMessageDelegationScope(new AIMessage({ id: 'work', content: 'Old work' }), prior),
  ], [root, briefing]);
  inputIds.add('work');
  assert.deepEqual(selectWorkerMessages(inherited, [], scope).priorEvidence.map(message => message.id), ['work']);
  const edited = merge(inherited, [new AIMessage({ id: 'work', content: 'Corrected' })]);
  assert.deepEqual(getAgentMessageDelegationScope(edited[1]), prior);
  const removed = merge(edited, [new RemoveMessage({ id: 'work' })]);
  const output = new AIMessage({ id: 'work', content: 'New reply' });
  const added = merge(removed, [output]);
  assert.deepEqual(getAgentMessageDelegationScope(added.at(-1)!), scope);
  assert.equal(getAgentMessageDelegationScope(output), null);
});

test('a resumed Worker publishes a replaced receipt only with its original delegation', () => {
  const scope = { lane: 'capability:general' as const, runId: 'run', delegationId: 'current' };
  const briefing = new HumanMessage({ id: 'briefing', content: 'Check both permits.' });
  const reducer = (delegationId: string) => createDelegationContinuation({
    model: new FakeToolCallingModel({ toolCalls: [] }), tools: [], promptSections: [], messages: [briefing],
    continuation: { scope: { ...scope, delegationId }, modelHistory: [], briefing, readDeliverableUris: () => [] },
  }, new Set([briefing.id!]), () => true)!.stateSchema.fields.messages.reducer;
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
