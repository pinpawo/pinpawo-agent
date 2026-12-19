import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { xmlTextBlock } from '../../../prompts/xml';
import { setAgentMessageMetadata, toolProtocolSafeMessages } from '../../messages';
import { renderExecutionHistory } from './executionHistory';
import { DELEGATE_CAPABILITY_TOOL_NAME as name } from '../executionMessages';

function dispatch(runId: string, status: 'error' | 'success', privateValue: string) {
  const call = { name, id: 'same-provider-id', args: { briefing: privateValue } };
  const metadata = { runId, ...(status === 'error' ? { lane: 'supervisor' } : { source: 'supervisor' }) };
  const request = setAgentMessageMetadata(new AIMessage({
    content: [{ type: 'reasoning', reasoning: privateValue }, { type: 'tool_call', ...call }],
    tool_calls: [call], name: 'runSupervisor',
    additional_kwargs: { reasoning_content: privateValue,
      tool_calls: [{ id: call.id, type: 'function', function: { name, arguments: JSON.stringify(call.args) } }] },
    response_metadata: { output_version: 'v1', provider: privateValue },
  }), metadata);
  const receipt = setAgentMessageMetadata(new ToolMessage({
    id: randomUUID(), name, tool_call_id: call.id, status, artifact: { privateValue },
    content: status === 'error' ? `Tool "${name}" not found` : JSON.stringify({ delivery: { text: `]]>${randomUUID()}` } }),
  }), metadata);
  return [request, receipt] as const;
}

test('only the original receipt data and status survive historical dispatch rendering', () => {
  const privateValue = randomUUID();
  const first = dispatch('old', 'success', privateValue);
  const second = dispatch('older', 'error', privateValue);
  const current = new HumanMessage(randomUUID());
  const input = [...first, ...second, current];
  const before = JSON.stringify(input);
  const { messages: visible } = renderExecutionHistory(input);
  assert.equal(visible.length, 3);
  for (const [index, receipt] of [first[1], second[1]].entries()) {
    const data = visible[index];
    assert.ok(AIMessage.isInstance(data) && ToolMessage.isInstance(receipt));
    assert.equal(data.id, receipt.id);
    assert.equal(data.text, xmlTextBlock('previous_execution', receipt.text,
      ` role="data" status="${receipt.status}"`));
    assert.deepEqual(data.tool_calls, []);
    assert.deepEqual(data.additional_kwargs, { reasoning_content: '' });
    assert.equal(data.name, undefined);
  }
  assert.equal(visible[2], current);
  assert.ok(!JSON.stringify(visible).includes(privateValue));
  assert.equal(JSON.stringify(input), before);
});

test('native runs retain even their private failed calls when provider IDs repeat across runs', () => {
  const prior = dispatch('past', 'success', randomUUID());
  const native = [...dispatch('kept', 'success', randomUUID()), ...dispatch('current', 'error', randomUUID())];
  const { messages: visible } = renderExecutionHistory([...prior, ...native], new Set(['kept', 'current']));
  assert.equal(visible.length, 1 + native.length);
  assert.equal(visible[0].id, prior[1].id);
  native.forEach((message, index) => assert.equal(visible[index + 1], message));
  assert.deepEqual(toolProtocolSafeMessages(visible), visible);
});

test('missing or mismatched dispatch pairs cannot produce evidence or leak provider blocks', () => {
  const [call, result] = dispatch('old', 'success', randomUUID());
  const unrelated = new HumanMessage(randomUUID());
  const [, otherRun] = dispatch('other', 'success', randomUUID());
  const contentOnly = new AIMessage({ content: [{ type: 'tool_use', name, input: { briefing: randomUUID() } }] });
  const rawOnly = new AIMessage({ content: '', additional_kwargs: {
    tool_calls: [{ type: 'function', id: 'raw', function: { name, arguments: '{' } }],
  } });
  assert.deepEqual(renderExecutionHistory([call, unrelated, result]).messages, [unrelated]);
  assert.deepEqual(renderExecutionHistory([call, otherRun, contentOnly, rawOnly, call]).messages, []);
  const failed = new ToolMessage({ name, status: 'error', content: randomUUID(), tool_call_id: 'raw' });
  const { messages: [visible] } = renderExecutionHistory([rawOnly, failed]);
  assert.ok(AIMessage.isInstance(visible) && visible.text.includes(failed.text));
});
