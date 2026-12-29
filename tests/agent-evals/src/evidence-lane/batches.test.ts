import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  setAgentMessageDelegationScope, setAgentMessageMetadata, type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import { collectWorkerEvidence } from '../../../../packages/pet-agent/src/agent/messages/evidence';

const scope: DelegationMessageScope = { lane: 'capability:inspect', runId: 'run', delegationId: 'work' };
const own = (row: BaseMessage) => setAgentMessageMetadata(row, { ...scope, owner: 'A' });
const call = (id: string) => ({ id, name: 'inspect', args: { file: id } });
const note = (content: string, ...ids: string[]) => own(new AIMessage({
  content, tool_calls: ids.map(call), additional_kwargs: { reasoning_content: 'hidden' },
}));
const result = (id: string, content: string, status: 'error' | 'success' = 'success') => own(new ToolMessage({
  name: 'inspect', tool_call_id: id, content, status, artifact: { private: true },
}));

test('a public note keeps its entire batch in receipt order, including failures and no later tail', () => {
  const rows = [
    note('', 'a'), result('a', 'before'),
    note('checking', 'a', 'b'), result('b', 'missing', 'error'), result('a', 'found'),
    note('retry', 'b'), result('b', 'now found'),
    note(' ', 'a'), result('a', 'after'), own(new AIMessage('final')),
  ];
  assert.deepEqual(collectWorkerEvidence(rows, scope, 'A').notes, [{
    message: { type: 'ai', content: 'checking', tool_calls: [call('a'), call('b')] },
    results: [
      { type: 'tool', name: 'inspect', tool_call_id: 'b', content: 'missing', status: 'error' },
      { type: 'tool', name: 'inspect', tool_call_id: 'a', content: 'found', status: 'success' },
    ],
  }, {
    message: { type: 'ai', content: 'retry', tool_calls: [call('b')] },
    results: [{ type: 'tool', name: 'inspect', tool_call_id: 'b', content: 'now found', status: 'success' }],
  }]);
});

test('incomplete, ambiguous and internal batches cannot borrow results from another scope or turn', () => {
  const rows = [
    note('incomplete', 'a', 'b'), result('a', 'one'),
    setAgentMessageDelegationScope(result('b', 'two'), { ...scope, delegationId: 'other' }),
    note('duplicate', 'a', 'a'), result('a', 'one'), result('a', 'two'),
    note('extra', 'a'), result('a', 'one'), result('a', 'two'),
    note('mismatch', 'a'), own(new ToolMessage({ name: 'other', tool_call_id: 'a', content: 'wrong' })),
    setAgentMessageMetadata(note('runtime', 'b'), { synthetic: true }), result('b', 'internal'),
    note('interrupted', 'b'), setAgentMessageMetadata(result('b', 'internal'), { runtimeNotice: 'subagent_budget' }),
    note('pending', 'b'),
  ];
  assert.deepEqual(collectWorkerEvidence(rows, scope, 'A').notes, []);
});

test('a foreign or unowned message excludes its entire batch without losing valid neighbors', () => {
  const rows = [
    note('before', 'a'), result('a', 'first'),
    note('mixed', 'a', 'b'), result('a', 'local'), setAgentMessageMetadata(result('b', 'foreign'), { owner: 'B' }),
    setAgentMessageMetadata(note('foreign', 'a'), { owner: 'B' }), result('a', 'local'),
    note('unknown', 'a'), setAgentMessageMetadata(result('a', 'unknown'), { owner: undefined }),
    note('after', 'a'), result('a', 'last'),
  ];
  assert.deepEqual(collectWorkerEvidence(rows, scope, 'A').notes.map(batch => batch.results.map(r => r.content)),
    [['first'], ['last']]);
});
