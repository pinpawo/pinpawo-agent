import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  setAgentMessageDelegationScope, setAgentMessageMetadata, type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import { publishNotes } from './notes';
import { evidenceMessages } from './publication';

const scope: DelegationMessageScope = { lane: 'capability:inspect', runId: 'run', delegationId: 'current' };
const own = (message: BaseMessage) => setAgentMessageDelegationScope(message, scope);
const call = (text: string, ...files: string[]) => own(new AIMessage({
  content: text, additional_kwargs: { reasoning_content: 'hidden' },
  tool_calls: files.map((file, i) => ({ name: 'inspect', args: { file }, id: String(i) })),
}));
const result = (file: string, i = 0) => own(new ToolMessage({
  id: 'msg-' + file, name: 'inspect', tool_call_id: String(i), content: file, artifact: { value: 'private' },
}));

test('note pairs follow earlier receipt order even for a parallel batch and reused call IDs', () => {
  const messages = [
    call('start', 'a', 'b'), result('b', 1), result('a'),
    call('first', 'c'), result('c'), call('next', 'd'), result('d'), own(new AIMessage('final')),
  ];
  const outputs = (depth: number) => publishNotes(messages, scope, depth)
    .map(note => [note.text, note.pairs.map(pair => [pair.args, pair.output])]);
  const a = [{ file: 'a' }, 'a'];
  const b = [{ file: 'b' }, 'b'];
  const c = [{ file: 'c' }, 'c'];
  assert.deepEqual(outputs(0), [['start', []], ['first', []], ['next', []]]);
  assert.deepEqual(outputs(1), [['start', []], ['first', [a]], ['next', [c]]]);
  assert.deepEqual(outputs(2), [['start', []], ['first', [b, a]], ['next', [a, c]]]);
});

test('only scoped public text and paired observations survive publication on delivery', () => {
  const notice = { synthetic: true, runtimeNotice: 'subagent_budget' };
  const other = { ...scope, delegationId: 'other' };
  const messages = [
    call(' ', 'a'), result('a'),
    setAgentMessageDelegationScope(call('other', 'x'), other),
    setAgentMessageDelegationScope(result('x'), other),
    call('', 'incomplete', 'missing'), result('incomplete'),
    setAgentMessageMetadata(call('notice', 'limit'), notice), setAgentMessageMetadata(result('limit'), notice),
    call('found', 'b'), result('b'), own(new AIMessage('final')),
  ];
  const publishedProgress = publishNotes(messages, scope, 2);
  const input = { workItemId: 'work', capability: 'inspect', task: 'task' };
  assert.deepEqual(evidenceMessages({ delivery: null, publishedProgress }, input, 'owner'), []);
  assert.deepEqual(evidenceMessages({ delivery: { scope }, publishedProgress: [] }, input, 'owner'), []);
  const [record] = evidenceMessages({ delivery: { scope }, publishedProgress }, input, 'owner');
  assert.deepEqual(JSON.parse(record.text), { scope, worker_progress: [{
    text: 'found', pairs: [{ tool: 'inspect', args: { file: 'a' }, output: 'a', call_id: '0' }],
  }] });
});
