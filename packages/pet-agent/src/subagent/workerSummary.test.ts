import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, AIMessageChunk, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { FakeToolCallingModel } from 'langchain';
import { getAgentMessageMetadata, setAgentMessageDelegationScope } from '../agent/messages';
import { selectWorkerHistory } from '../agent/orchestrator/messageViews';
import { prepareWorkerMessages } from './workerHistory';
import { isWorkerSummary, summarizeWorkerHistory } from './workerSummary';

const prior = { lane: 'capability:general' as const, runId: 'r1', delegationId: 'first' };
const current = { ...prior, runId: 'r2', delegationId: 'second' };

function fixture() {
  const model = new FakeToolCallingModel({ toolCalls: [] });
  const messages = [new HumanMessage('Main request'), new HumanMessage('New assignment')];
  const history = ['alpha', 'beta'].flatMap(path => [
    new AIMessage({ content: '', tool_calls: [{ name: 'read', id: 'call0', args: { path } }] }),
    new ToolMessage({ tool_call_id: 'call0', content: path === 'alpha' ? 'value-1' : 'value-2' }),
  ]).map(message => setAgentMessageDelegationScope(message, prior));
  const delegation = { scope: current, modelHistory: [messages[0]], briefing: messages[1] };
  const input = { model, messages, delegation, tools: [], promptSections: [], contextWindowTokens: 3_000 };
  return { input, history, messages: [messages[0], ...history] };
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

test('a successful summary is checked against the full view only once', async () => {
  const { input, messages } = fixture();
  input.model.invoke = async () => new AIMessageChunk('Two findings');
  const checks: BaseMessage[][] = [];
  const branch = await prepareWorkerMessages(input, messages, view => {
    if (view.some(ToolMessage.isInstance)) return false;
    if (view.some(isWorkerSummary)) checks.push(view);
    return true;
  });
  assert.deepEqual(checks, [branch.messages]);
  assert.deepEqual(branch.deferred, []);
  assert.equal(branch.retry, false);
});

test('failed or truncated cuts leave the original records available to a later attempt', async () => {
  for (const outcome of ['empty', 'length', 'error', 'oversized']) {
    const { input, history, messages } = fixture();
    input.model.invoke = async () => {
      if (outcome === 'error') throw new Error('temporary model failure');
      return new AIMessageChunk({ content: outcome === 'empty' ? '' : 'partial',
        response_metadata: { finish_reason: outcome === 'length' ? 'length' : 'stop' } });
    };
    const branch = await prepareWorkerMessages(input, messages, view =>
      !view.some(ToolMessage.isInstance) && !(outcome === 'oversized' && view.some(isWorkerSummary)));
    const [root, gap, briefing] = branch.messages;
    assert.deepEqual([root, briefing], input.messages);
    assert.equal(branch.retry, true);
    assert.equal(getAgentMessageMetadata(gap).source, 'worker_history_gap');
    assert.ok(!gap.text.includes('partial'));
    const late = setAgentMessageDelegationScope(new AIMessage('Later correction'), current);
    const recovered = [...messages, ...branch.messages, late];
    assert.deepEqual(selectWorkerHistory(recovered, current.lane), [...history, late]);
  }
});

test('a gap outside the model budget still carries the summary usage for this delegation', async () => {
  const { input, messages } = fixture();
  input.model.invoke = async () => new AIMessageChunk({
    content: '', usage_metadata: { input_tokens: 20, output_tokens: 1, total_tokens: 21 },
  });
  const branch = await prepareWorkerMessages(input, messages, view => view.length === input.messages.length);
  assert.deepEqual(branch.messages, input.messages);
  assert.equal(branch.retry, true);
  assert.equal(branch.deferred.length, 1);
  const gap = getAgentMessageMetadata(branch.deferred[0]);
  assert.equal(gap.source, 'worker_history_gap');
  assert.equal(gap.delegationId, current.delegationId);
  assert.deepEqual(gap.capabilityTokenUsage, { inputTokens: 20, outputTokens: 1, totalTokens: 21 });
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
