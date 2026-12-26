import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, RemoveMessage, type BaseMessage } from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { getAgentMessageDelegationScope, getAgentMessageMetadata, setAgentMessageDelegationScope } from '../agent/messages';
import { selectWorkerMessages } from '../agent/orchestrator/messageViews';
import { createDelegationContinuation } from './continuation';

test('Worker ownership follows native replacements, removals and new Root input with a reused ID', () => {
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

test('returning to the original owner cannot reclaim a message replaced during a foreign resume', () => {
  const scope = { lane: 'capability:general' as const, runId: 'run', delegationId: 'current' };
  const briefing = new HumanMessage({ id: 'briefing', content: 'Check both permits.' });
  const reducer = (evidenceOwner?: string) => createDelegationContinuation({
    model: new FakeToolCallingModel({ toolCalls: [] }), tools: [], promptSections: [], messages: [briefing],
    continuation: { scope, evidenceOwner, modelHistory: [], briefing, readDeliverableUris: () => [] },
  }, new Set([briefing.id!]), () => true)!.stateSchema.fields.messages.reducer;
  const local = reducer('A');
  const foreign = reducer();
  const note = (id: string, content: string) => new AIMessage({ id, content });
  const original = local([], [note('one', 'First'), note('two', 'Second')]);
  const changed = foreign(original, [note('two', 'Changed')]);
  const resumed: BaseMessage[] = local(changed, [note('two', 'Changed again'), note('three', 'Third')]);
  assert.deepEqual(resumed.map(m => getAgentMessageMetadata(m).owner), ['A', null, 'A']);
  assert.deepEqual(getAgentMessageDelegationScope(resumed[1]), scope);
});
