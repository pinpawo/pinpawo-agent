import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { queryAgentMessages, setAgentMessageDelegationScope, setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { markSubagentGuardStop } from '../../../../packages/pet-agent/src/subagent/guardStop';
import { compactHistory } from './carry';

const previous = { lane: 'capability:freight' as const, runId: 'first', delegationId: 'one' };
const next = { ...previous, runId: 'second', delegationId: 'two' };
function summary(id: string, retainedFrom: string) {
  return setAgentMessageMetadata(new HumanMessage({ id, content: id }), {
    source: 'worker_summary', synthetic: true, retainedFrom, ...previous,
  });
}
function batch(id: string, count = 1) {
  const calls = Array.from({ length: count }, (_, i) => ({ name: 'lookup', id: id + '-' + i, args: {} }));
  return [new AIMessage({ id, content: '', tool_calls: calls }), ...calls.map(c =>
    new ToolMessage({ name: c.name, tool_call_id: c.id, content: c.id }))]
    .map(m => setAgentMessageDelegationScope(m, previous));
}

test('private summaries remain isolated and only the latest matching cut may cross runs', () => {
  const first = summary('earlier', 'a'), current = summary('latest', 'b');
  const other = setAgentMessageDelegationScope(summary('unrelated', 'c'), { ...previous, lane: 'capability:other' });
  const all = [...batch('a'), first, ...batch('b'), current, other];
  assert.deepEqual(queryAgentMessages(all).main().supervisor(next.runId).select().messages, []);
  assert.deepEqual(queryAgentMessages(all).delegation(next).select().messages, []);
  assert.deepEqual(compactHistory(all, next, 'summary', () => true, new Set()), [current]);
  assert.deepEqual(compactHistory(all, next, 'tail', () => false, new Set()), []);
  assert.deepEqual(compactHistory(batch('a'), next, 'tail', () => true, new Set()), []);
});

test('the summary retains whole batches from its cut, respecting size, missing returns and reserved IDs', () => {
  const recent = batch('recent', 2), last = batch('last');
  const cut = summary('summary', 'recent');
  const notice = setAgentMessageMetadata(setAgentMessageDelegationScope(new AIMessage('notice'), previous),
    { runtimeNotice: 'subagent_budget' });
  const stop = setAgentMessageDelegationScope(markSubagentGuardStop(new AIMessage('stop'), 'subagent_context_limit_reached'), previous);
  const history = [...batch('covered'), ...recent, cut, ...last, ...batch('unfinished', 2).slice(0, 2), notice, stop];
  const pick = (n: number, reserved: string[] = []) =>
    compactHistory(history, next, 'tail', (ms: BaseMessage[]) => ms.length <= n, new Set(reserved));
  assert.deepEqual(pick(6), [cut, ...recent, ...last]);
  assert.deepEqual(pick(5), [cut, ...last]);
  assert.deepEqual(pick(2), [cut]);
  assert.deepEqual(pick(6, ['recent-0']), [cut, ...last]);
  assert.deepEqual(pick(6, ['last-0']), [cut]);
});
