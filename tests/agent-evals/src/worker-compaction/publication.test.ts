import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { setAgentMessageDelegationScope as tag, setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { candidates, resolveSelection } from './publication';

const lane = 'capability:shipping';
function scope(id: string) {
  return { delegationId: id, lane, runId: 'run' } as const;
}
function pair(id: string, content: string, replyOwner = id) {
  return [
    tag(new AIMessage({ content: '', tool_calls: [{ name: 'register', id: 'same', args: { id } }] }), scope(id)),
    tag(new ToolMessage({ name: 'register', content, tool_call_id: 'same', artifact: { private: true } }), scope(replyOwner)),
  ];
}

test('publication keeps provenance and original results, not summaries, unmatched calls or hidden artifacts', () => {
  const summary = tag(new HumanMessage('A receipt from a summary'), scope('old'));
  setAgentMessageMetadata(summary, { synthetic: true, source: 'worker_summary' });
  const view: BaseMessage[] = [summary, ...pair('prior', 'one'), ...pair('current', 'two'),
    ...pair('current', 'wrong scope', 'prior'), pair('current', 'no receipt')[0]];
  const rows = candidates(view, 'current', lane);
  assert.deepEqual(rows.map(r => [r.ref, r.period, r.output]), [[1, 'previous', 'one'], [2, 'current', 'two']]);
  assert.equal(JSON.stringify(rows).includes('private'), false);
  assert.deepEqual(candidates(view, 'current', 'capability:other'), []);
  assert.equal(candidates(pair('prior', 'one'), 'current', lane)[0]?.period, 'previous');
});

test('choosing nothing is valid and a made-up receipt cannot change a tool return', () => {
  const rows = candidates(pair('current', 'a'.repeat(600) + 'final'), 'current', lane);
  assert.ok(rows[0].output.length < 600 && rows[0].output.endsWith('final'));
  assert.deepEqual(resolveSelection(rows, new AIMessage('')), { selected: [], invalid: 0 });
  const reply = new AIMessage({ content: '', tool_calls: [
    { name: 'publish_evidence', args: { references: [1, 1, 999] } },
    { name: 'publish_evidence', args: { references: [1], output: 'changed' } },
  ] });
  assert.deepEqual(resolveSelection(rows, reply), { selected: rows, invalid: 2 });
});
