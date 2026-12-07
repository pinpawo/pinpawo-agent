import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { messagesStateReducer } from '@langchain/langgraph';
import { setAgentMessageDelegationScope, type DelegationMessageScope } from './metadata';
import { queryAgentMessages } from './query';
import { reconcileDelegationMessages } from './reconciliation';

test('delegation reconciliation changes only the explicitly retired message scope', () => {
  const previous: DelegationMessageScope = { lane: 'capability:notes', runId: 'r1', delegationId: 'd1' };
  const next: DelegationMessageScope = { ...previous, delegationId: 'd2' };
  const otherLane = { ...previous, lane: 'capability:calendar' as const };
  const otherRun = { ...previous, runId: 'r2' };
  const main = new HumanMessage({ id: 'main', content: 'A conversation.' });
  const carried = setAgentMessageDelegationScope(new AIMessage({ id: 'observation', content: 'A note.' }), previous);
  const removed = setAgentMessageDelegationScope(new HumanMessage({ id: 'old', content: 'An outdated note.' }), previous);
  const calendar = setAgentMessageDelegationScope(new AIMessage({ id: 'calendar', content: 'A calendar entry.' }), otherLane);
  const newer = setAgentMessageDelegationScope(new AIMessage({ id: 'run2', content: 'An unrelated note.' }), otherRun);
  const history = [main, carried, removed, calendar, newer];
  const added = new HumanMessage({ id: 'new', content: 'An extra note.' });

  const updates = reconcileDelegationMessages({ history, scope: next, retiredScopes: [previous], messages: [carried, added] });
  const resultingHistory = messagesStateReducer(history, updates);
  const query = queryAgentMessages(resultingHistory);
  assert.deepEqual(query.main().select().messages, [main]);
  assert.deepEqual(query.delegation(previous).select().messages, []);
  assert.deepEqual(query.delegation(otherLane).select().messages, [calendar]);
  assert.deepEqual(query.delegation(otherRun).select().messages, [newer]);
  const selected = query.delegation(next).select().messages;
  assert.deepEqual(selected.map(message => ({ id: message.id, text: message.text })), [
    { id: 'observation', text: 'A note.' }, { id: 'new', text: 'An extra note.' },
  ]);
  assert.deepEqual(queryAgentMessages(history).delegation(previous).select().messages, [carried, removed]);
  assert.throws(() => reconcileDelegationMessages({
    history, scope: next, retiredScopes: [previous], messages: [main],
  }), /does not belong to another active message/);
});
