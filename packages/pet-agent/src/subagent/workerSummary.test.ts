import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { getAgentMessageMetadata, setAgentMessageDelegationScope } from '../agent/messages';
import { selectWorkerHistory } from '../agent/orchestrator/messageViews';
import { summarizeWorkerHistory } from './workerSummary';

const prior = { lane: 'capability:general' as const, runId: 'r1', delegationId: 'first' };
const current = { ...prior, runId: 'r2', delegationId: 'second' };
const later = { ...current, delegationId: 'third' };

function fixture() {
  const model = new FakeToolCallingModel({ toolCalls: [] });
  const messages = [new HumanMessage('Main request'), new HumanMessage('New assignment')];
  const history = ['alpha', 'beta'].flatMap(path => [
    new AIMessage({ content: '', tool_calls: [{ name: 'read', id: 'call0', args: { path } }] }),
    new ToolMessage({ tool_call_id: 'call0', content: path === 'alpha' ? 'value-1' : 'value-2' }),
  ]).map(message => setAgentMessageDelegationScope(message, prior));
  const input = { model, messages, tools: [], promptSections: [], contextWindowTokens: 3_000 };
  return { input, history, messages: [...messages, ...history] };
}

test('summary input pairs receipts in order when a provider reuses a call ID', async () => {
  const { input, history, messages } = fixture();
  const seen: BaseMessage[][] = [];
  input.model.invoke = async prompt => {
    seen.push(prompt as BaseMessage[]);
    return new AIMessageChunk('Two findings');
  };
  const record = await summarizeWorkerHistory(input, history, messages, () => true);
  assert.equal(getAgentMessageMetadata(record).source, 'worker_summary');
  assert.equal(seen.length, 1);
  const text = seen[0].map(message => message.text).join('\n');
  let previous = -1;
  for (const fact of ['alpha', 'value-1', 'beta', 'value-2']) {
    assert.ok(text.indexOf(fact) > previous);
    previous = text.indexOf(fact);
  }
  for (const message of input.messages) assert.ok(!text.includes(message.text));
});

test('failed or truncated cuts leave the original records available to a later attempt', async () => {
  for (const outcome of ['empty', 'length', 'error', 'oversized']) {
    const { input, history, messages } = fixture();
    input.model.invoke = async () => {
      if (outcome === 'error') throw new Error('temporary model failure');
      return new AIMessageChunk({ content: outcome === 'empty' ? '' : 'partial',
        response_metadata: { finish_reason: outcome === 'length' ? 'length' : 'stop' } });
    };
    const gap = await summarizeWorkerHistory(input, history, messages, () => outcome !== 'oversized');
    assert.equal(getAgentMessageMetadata(gap).source, 'worker_history_gap');
    assert.ok(!gap.text.includes('partial'));
    const saved = [...messages, setAgentMessageDelegationScope(gap, current)];
    assert.deepEqual(selectWorkerHistory(saved, current), [gap]);
    const late = setAgentMessageDelegationScope(new AIMessage('Later correction'), current);
    assert.deepEqual(selectWorkerHistory([...saved, late], later), [...history, late]);
  }
});

test('cancellation between chunks cannot publish a partial summary', async () => {
  const { input, history, messages } = fixture();
  const abort = new AbortController();
  history.push(setAgentMessageDelegationScope(new AIMessage('evidence'.repeat(4_000)), prior));
  input.model.invoke = async () => {
    abort.abort();
    return new AIMessageChunk('partial');
  };
  await assert.rejects(summarizeWorkerHistory(input, history, messages, () => true, abort.signal),
    { name: 'AbortError' });
});
