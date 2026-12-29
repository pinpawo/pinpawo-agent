import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { createEntryGoal, ENTRY_ROUTING_LANE, setAgentMessageDelegationScope, setAgentMessageMetadata } from './metadata';
import { isMainConversationMessage, isPublicConversationMessage, queryAgentMessages } from './query';
import { createContextCompactionMessage } from '../orchestrator/contextCompaction';

const scope = {
  lane: 'capability:general' as const,
  runId: 'run-1',
  delegationId: 'delegation-1',
};

test('the temporary Supervisor batch stays in main without becoming a public call', () => {
  const request = (...names: string[]) => setAgentMessageMetadata(new AIMessage({
    content: '', tool_calls: names.map((name, i) => ({ name, id: String(i), args: {} })),
  }), { runId: 'current', source: 'supervisor' });
  const batch = request('delegate_capability', 'delegate_capability');
  assert.deepEqual(queryAgentMessages([batch]).main().select().messages, [batch]);
  assert.equal(isPublicConversationMessage(batch), false);
  assert.equal(isPublicConversationMessage(request('delegate_capability')), true);
  assert.equal(isPublicConversationMessage(request('read', 'lookup')), true);
});

test('goals are opt-in and latest follows message order across a run without a new goal', () => {
  const first = createEntryGoal('z', 'First');
  const last = createEntryGoal('a', 'Revised');
  const user = new HumanMessage({ id: 'user', content: 'Change direction' });
  const next = new HumanMessage({ id: 'next', content: 'Continue' });
  const query = queryAgentMessages([first, user, last, next]);
  assert.deepEqual(query.main().select().messages, [user, next]);
  assert.equal(isPublicConversationMessage(last), false);
  assert.deepEqual(query.goals('latest').select().messages, [last]);
  assert.deepEqual(query.main().goals('latest').select().messages, [user, last, next]);
  assert.deepEqual(query.main().goals('all').select().messages, [first, user, last, next]);
  assert.deepEqual(query.main().goals({ runId: 'z' }).select().messages, [first, user, next]);
  assert.deepEqual(query.main().goals({ runId: 'next' }).select().messages, [user, next]);
  assert.deepEqual(query.main().goals('latest').select().diagnostics.excluded,
    [{ messageId: first.id, reason: 'goal_not_selected' }]);
  assert.deepEqual(queryAgentMessages([user]).goals('latest').select().messages, []);
});

test('Entry can select current corrections without replaying a prior route with the same tool ID', () => {
  const route = (runId: string) => setAgentMessageMetadata(new AIMessage({ id: runId, content: '',
    tool_calls: [{ id: 'reused', name: 'continue', args: {} }],
  }), { lane: ENTRY_ROUTING_LANE, runId });
  const old = route('old');
  const current = route('current');
  const query = queryAgentMessages([old, current]);
  assert.deepEqual(query.entryRouting('current').select().messages, [current]);
  assert.deepEqual(query.entryRouting().select().messages, [old, current]);
});

test('query chains main and an exact delegation while preserving chronology', () => {
  const mainBefore = new HumanMessage({ id: 'main-before', content: 'goal' });
  const delegation = setAgentMessageDelegationScope(
    new AIMessage({ id: 'delegation', content: 'result' }),
    scope,
  );
  const mainAfter = new HumanMessage({ id: 'main-after', content: 'continue' });

  const selection = queryAgentMessages([mainBefore, delegation, mainAfter])
    .main()
    .delegation(scope)
    .select();

  assert.deepEqual(selection.messages, [mainBefore, delegation, mainAfter]);
  assert.deepEqual(selection.diagnostics.selectedMessageIds, [
    'main-before',
    'delegation',
    'main-after',
  ]);
});

test('query is immutable and only selects explicitly requested sources', () => {
  const main = new HumanMessage({ id: 'main', content: 'goal' });
  const delegation = setAgentMessageDelegationScope(
    new AIMessage({ id: 'delegation', content: 'result' }),
    scope,
  );
  const base = queryAgentMessages([main, delegation]);
  const mainQuery = base.main();

  assert.deepEqual(base.select().messages, []);
  assert.deepEqual(mainQuery.select().messages, [main]);
  assert.deepEqual(
    mainQuery.delegation(scope).select().messages,
    [main, delegation],
  );
});

test('query is bound to the canonical snapshot captured at creation', () => {
  const first = new HumanMessage({ id: 'first', content: 'first' });
  const later = new HumanMessage({ id: 'later', content: 'later' });
  const canonical = [first];
  const query = queryAgentMessages(canonical).main();

  canonical.push(later);

  assert.deepEqual(query.select().messages, [first]);
});

test('query explains exclusions without copying message content', () => {
  const current = setAgentMessageDelegationScope(
    new AIMessage({ id: 'current', content: 'current private message' }),
    scope,
  );
  const other = setAgentMessageDelegationScope(
    new AIMessage({ id: 'other', content: 'other private message' }),
    { ...scope, delegationId: 'delegation-2' },
  );
  const unsupported = setAgentMessageMetadata(
    new AIMessage({ id: 'unsupported', content: 'legacy internal' }),
    { lane: 'orchestrator' },
  );

  const selection = queryAgentMessages([current, other, unsupported])
    .delegation(scope)
    .select();

  assert.deepEqual(selection.messages, [current]);
  assert.deepEqual(selection.diagnostics.excluded, [
    { messageId: 'other', reason: 'scope_mismatch' },
    { messageId: 'unsupported', reason: 'unsupported_lane' },
  ]);
});

test('query rejects a capability lane message with an incomplete scope', () => {
  const invalid = setAgentMessageMetadata(
    new AIMessage({ id: 'invalid', content: 'result' }),
    { lane: scope.lane },
  );

  assert.throws(
    () => queryAgentMessages([invalid]).delegation(scope).select(),
    /missing delegationId or another part of its complete scope/,
  );
});

test('Worker history selects scoped messages from its own lane across delegations and runs', () => {
  const first = setAgentMessageDelegationScope(new AIMessage({ id: 'first', content: 'work' }), scope);
  const retry = setAgentMessageDelegationScope(new AIMessage({ id: 'retry', content: 'retry' }),
    { ...scope, delegationId: 'delegation-2' });
  const resumed = setAgentMessageDelegationScope(new HumanMessage({ id: 'resumed', content: 'attachment' }),
    { ...scope, runId: 'run-2', delegationId: 'delegation-3' });
  const otherScope = { ...scope, lane: 'capability:other' as const };
  const other = setAgentMessageDelegationScope(new AIMessage({ id: 'other', content: 'other' }), otherScope);
  const briefing = setAgentMessageMetadata(new HumanMessage({ id: 'briefing', content: 'task' }),
    { runId: scope.runId, delegationId: scope.delegationId });
  const query = queryAgentMessages([first, briefing, other, retry, resumed]);
  const worker = query.workerHistory(scope.lane);
  const selection = worker.workerHistory(scope.lane).select();
  assert.deepEqual(selection.messages, [first, retry, resumed]);
  assert.deepEqual(selection.diagnostics.excluded, [
    { messageId: 'briefing', reason: 'main_not_selected' },
    { messageId: 'other', reason: 'scope_mismatch' },
  ]);
  assert.deepEqual(worker.delegation(otherScope).select().messages, [first, other, retry, resumed]);
  assert.deepEqual(query.delegation(scope).select().messages, [first]);
  assert.deepEqual(query.main().select().messages, [briefing]);
  assert.deepEqual(query.select().messages, []);
});

test('Worker history requires a named lane and complete ownership on that lane', () => {
  assert.throws(() => queryAgentMessages([]).workerHistory('capability:'), /capability lane/);
  for (const missing of ['runId', 'delegationId']) {
    const invalid = setAgentMessageMetadata(new AIMessage('private'), { ...scope, [missing]: ' ' });
    const query = queryAgentMessages([invalid]);
    assert.throws(() => query.workerHistory(scope.lane).select(), /complete scope/);
    assert.deepEqual(query.main().select().messages, []);
  }
});

test('Supervisor working history is run-scoped without changing main or Capability ownership', () => {
  const main = new HumanMessage({ id: 'user', content: 'request' });
  const control = setAgentMessageMetadata(new AIMessage({ id: 'control', content: '',
    tool_calls: [{ id: 'c1', name: 'update_plan',
      args: { add: [{ capability: 'general', objective: 'Inspect.' }] } }],
  }), { lane: 'supervisor', runId: 'run-1' });
  const confirmation = setAgentMessageMetadata(new ToolMessage({ id: 'confirmation',
    content: 'submitted', tool_call_id: 'c1', name: 'update_plan',
  }), { lane: 'supervisor', runId: 'run-1' });
  const nextRun = setAgentMessageMetadata(new AIMessage({ id: 'next-run', content: 'working' }),
    { lane: 'supervisor', runId: 'run-2' });
  const privateMessage = setAgentMessageDelegationScope(new AIMessage({ id: 'private', content: 'private' }), scope);
  const canonical = [main, control, confirmation, privateMessage, nextRun];
  const query = queryAgentMessages(canonical);
  assert.deepEqual(query.main().select().messages, [main]);
  assert.deepEqual(query.workerHistory(scope.lane).select().messages, [privateMessage]);
  assert.deepEqual(query.main().delegation(scope).select().messages, [main, privateMessage]);
  assert.deepEqual(query.main().supervisor('run-1').select().messages, [main, control, confirmation]);
  assert.deepEqual(query.main().supervisor('run-2').select().messages, [main, nextRun]);
  assert.deepEqual(query.select().messages, []);
  assert.equal(canonical.length, 5, 'resetting the work view must not delete canonical history');
  assert.throws(() => query.supervisor(''), /run id/);
});

test('Supervisor messages cannot fall back to main when their run identity is missing', () => {
  const message = setAgentMessageMetadata(new AIMessage({ content: 'private' }), { lane: 'supervisor' });
  assert.throws(() => queryAgentMessages([message]).main().select(), /missing its run id/);
});

test('Entry lane stays out of main and Supervisor work regardless of record position', () => {
  const routing = { lane: ENTRY_ROUTING_LANE };
  const call = setAgentMessageMetadata(new AIMessage({
    id: 'routing-call', content: '', tool_calls: [{ name: 'route', id: 'route-id', args: {} }],
  }), routing);
  const user = new HumanMessage({ id: 'user', content: 'Continue.' });
  const receipt = setAgentMessageMetadata(new ToolMessage({
    id: 'routing-receipt', name: 'route', content: 'Routed.', tool_call_id: 'route-id',
  }), routing);
  const canonical = [call, user, receipt];
  const query = queryAgentMessages(canonical);
  assert.deepEqual(query.workerHistory(scope.lane).select().messages, []);
  assert.deepEqual(query.main().supervisor('run-1').select().messages, [user]);
  const main = query.main();
  const entry = main.entryRouting().entryRouting().select();
  assert.deepEqual(entry.messages, canonical);
  assert.deepEqual(entry.diagnostics.selectedMessageIds, ['routing-call', 'user', 'routing-receipt']);
  assert.deepEqual(query.entryRouting().select().messages, [call, receipt]);
  assert.deepEqual(main.select().messages, [user]);
  assert.deepEqual(main.select().diagnostics.excluded, [
    { messageId: 'routing-call', reason: 'entry_routing_not_selected' },
    { messageId: 'routing-receipt', reason: 'entry_routing_not_selected' },
  ]);
  assert.equal(isMainConversationMessage(call), false);
  assert.equal(isPublicConversationMessage(receipt), false);
});

test('conversation predicates: lanes are private, compaction stays main but is not public', () => {
  const user = new HumanMessage({ id: 'user', content: 'goal' });
  const delegation = setAgentMessageDelegationScope(new AIMessage({ id: 'delegation', content: 'work' }), scope);
  const supervisor = setAgentMessageMetadata(new AIMessage({ id: 'supervisor', content: 'check' }), { lane: 'supervisor', runId: 'run-1' });
  const compaction = createContextCompactionMessage('earlier context', 4);

  assert.deepEqual([user, delegation, supervisor, compaction].map(isMainConversationMessage), [true, false, false, true]);
  assert.deepEqual([user, delegation, supervisor, compaction].map(isPublicConversationMessage), [true, false, false, false]);
  // The model still reads the compaction summary as main history.
  assert.deepEqual(queryAgentMessages([user, delegation, compaction]).main().select().messages, [user, compaction]);
});
