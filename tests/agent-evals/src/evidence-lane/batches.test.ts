import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  setAgentMessageDelegationScope, setAgentMessageMetadata, type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import { collectWorkerEvidence } from '../../../../packages/pet-agent/src/agent/messages/evidence';

const scope: DelegationMessageScope = { lane: 'capability:inspect', runId: 'run', delegationId: 'work' };
let seq = 0;
const scoped = (row: BaseMessage) => {
  row.id = 'message-' + ++seq;
  return setAgentMessageDelegationScope(row, scope);
};
const call = (id: string) => ({ id, name: 'inspect', args: { file: id } });
const note = (content: string, ...ids: string[]) => scoped(new AIMessage({
  content, tool_calls: ids.map(call), additional_kwargs: { reasoning_content: 'hidden' },
}));
const result = (id: string, content: string, status: 'error' | 'success' = 'success') => scoped(new ToolMessage({
  name: 'inspect', tool_call_id: id, content, status, artifact: { private: true },
}));

test('publish native annotated batches in receipt order, including failures, then the final text', () => {
  const rows = [
    note('', 'a'), result('a', 'before'),
    note('checking', 'a', 'b'), result('b', 'missing', 'error'), result('a', 'found'),
    note('retry', 'b'), result('b', 'now found'),
    note(' ', 'a'), result('a', 'after'), scoped(new AIMessage('final')),
  ];
  const published = collectWorkerEvidence(rows, scope);
  const expected = [rows[2], rows[3], rows[4], rows[5], rows[6], rows[9]];
  assert.deepEqual(published.map(m => [m.id, m.type, m.text]), expected.map(m => [m.id, m.type, m.text]));
  const [checking, retry, tail] = published.filter(AIMessage.isInstance);
  assert.deepEqual(checking.tool_calls, [call('a'), call('b')]);
  assert.deepEqual(retry.tool_calls, [call('b')]);
  assert.equal(tail.text, 'final');
  assert.deepEqual(published.filter(ToolMessage.isInstance).map(m => [m.tool_call_id, m.status]),
    [['b', 'error'], ['a', 'success'], ['b', 'success']]);
  assert.doesNotMatch(JSON.stringify(published), /hidden|private/);
});

test('incomplete, ambiguous and internal batches cannot borrow results from another scope or turn', () => {
  const rows = [
    note('incomplete', 'a', 'b'), result('a', 'one'),
    setAgentMessageDelegationScope(result('b', 'two'), { ...scope, delegationId: 'other' }),
    note('duplicate', 'a', 'a'), result('a', 'one'), result('a', 'two'),
    note('extra', 'a'), result('a', 'one'), result('a', 'two'),
    note('mismatch', 'a'), scoped(new ToolMessage({ name: 'other', tool_call_id: 'a', content: 'wrong' })),
    setAgentMessageMetadata(note('runtime', 'b'), { synthetic: true }), result('b', 'internal'),
    note('interrupted', 'b'), setAgentMessageMetadata(result('b', 'internal'), { runtimeNotice: 'subagent_budget' }),
    note('pending', 'b'),
  ];
  assert.deepEqual(collectWorkerEvidence(rows, scope), []);
});
