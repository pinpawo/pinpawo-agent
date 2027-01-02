import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AIMessage, AIMessageChunk, mapChatMessagesToStoredMessages, mapStoredMessagesToChatMessages, type ToolCall,
} from '@langchain/core/messages';
import { checkModelToolCalls, ToolCallProtocolError } from './toolCallProtocol';

const call = (id: string | undefined, n: number): ToolCall => ({ id, name: 'read', args: { n } });
const raw = (c: ToolCall) => ({
  id: c.id!, type: 'function' as const, function: { name: c.name, arguments: JSON.stringify(c.args) },
});

test('different IDs with identical arguments remain separate and preserve the native instance', () => {
  const message = new AIMessage({ content: '', tool_calls: [call('a', 1), call('b', 1)] });
  assert.equal(checkModelToolCalls(message), message);
});

test('mixed recovery matches by payload across reordered native copies and survives a round trip', () => {
  const calls = [call('a', 1), call(' ', 2), call('a', 1), call(undefined, 3)];
  const thought = { type: 'reasoning' as const, reasoning: 'think' };
  const message = new AIMessage({
    id: 'row', tool_calls: calls, response_metadata: { output_version: 'v1' },
    content: [thought, ...calls.slice().reverse().map(c => ({ type: 'tool_call' as const, ...c }))],
    additional_kwargs: { tool_calls: [calls[1], calls[0], calls[3], calls[2]].map(raw) },
    usage_metadata: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
  });
  const before = JSON.stringify(message);
  const result = checkModelToolCalls(message);
  assert.equal(JSON.stringify(message), before);
  assert.equal(checkModelToolCalls(result), result);
  const [stored] = mapStoredMessagesToChatMessages(JSON.parse(JSON.stringify(mapChatMessagesToStoredMessages([result]))));
  assert.ok(AIMessage.isInstance(stored));
  for (const current of [result, stored]) {
    assert.equal(current.id, 'row');
    assert.deepEqual(current.usage_metadata, message.usage_metadata);
    const [a, b, c] = current.tool_calls!;
    assert.equal(current.tool_calls!.length, 3);
    assert.equal(a.id, 'a');
    assert.ok(b.id?.trim() && c.id?.trim());
    assert.equal(new Set([a.id, b.id, c.id]).size, 3);
    assert.deepEqual(current.content, [thought, ...[c, a, b].map(t => ({ type: 'tool_call', ...t }))]);
    assert.deepEqual(current.additional_kwargs.tool_calls, [b, a, c].map(raw));
  }
});

test('Responses output items retain their own IDs and agree with the recovered call IDs', () => {
  const items = [call('c', 1), call('c', 1), call('', 2)];
  const output = items.map((c, i) => ({
    type: 'function_call', name: c.name, id: `fc_${i}`, call_id: c.id, arguments: JSON.stringify(c.args),
  }));
  const reasoning = { type: 'reasoning', id: 'rs_0', summary: [] };
  const source = new AIMessage({
    content: [], tool_calls: items,
    response_metadata: { output: [reasoning, output[2], output[0], output[1]] },
    additional_kwargs: { __openai_function_call_ids__: { c: 'fc_1', '': 'fc_2' } },
  });
  const repaired = checkModelToolCalls(source);
  const [a, b] = repaired.tool_calls!;
  assert.equal(a.id, 'c');
  assert.ok(b.id);
  assert.deepEqual(repaired.response_metadata.output, [reasoning, { ...output[2], call_id: b.id }, output[0]]);
  assert.deepEqual(repaired.additional_kwargs.__openai_function_call_ids__, { c: 'fc_0', [b.id]: 'fc_2' });
  assert.equal(output[2].call_id, '');
});

test('a missing ID is recovered only from a complete, normally finished legacy chunk', () => {
  const make = (args: string, finish_reason?: string) => new AIMessageChunk({
    content: '', response_metadata: { finish_reason },
    tool_call_chunks: [{ index: 0, name: 'read', args }, { index: 1, name: 'read', id: 'b', args: '{"n":2}' }],
  });
  const good = make('{"n":1}', 'tool_calls');
  assert.equal(good.invalid_tool_calls?.length, 1);
  const result = checkModelToolCalls(good);
  assert.equal(good.invalid_tool_calls?.length, 1);
  assert.deepEqual(result.invalid_tool_calls, []);
  assert.equal(result.tool_calls?.length, 2);
  assert.ok(result.tool_calls?.[0].id);
  assert.equal(result.tool_calls?.[1].id, 'b');
  for (const message of [make('{"n":1', 'tool_calls'), make('', 'tool_calls'), make('{}', 'length'), make('{}')]) {
    assert.throws(() => checkModelToolCalls(message), ToolCallProtocolError);
  }
});

test('conflicts, ambiguous missing calls and inconsistent native copies never become additional calls', () => {
  for (const message of [
    new AIMessage({ content: '', tool_calls: [call('', 1), call('x', 2), call('x', 3)] }),
    new AIMessage({ content: '', tool_calls: [call('x', 2), { ...call('x', 2), name: 'other' }] }),
    new AIMessage({ content: '', tool_calls: [call('', 1), call(undefined, 1)] }),
    new AIMessage({ content: '', tool_calls: [call('', 1)], additional_kwargs: { tool_calls: [raw(call('', 2))] } }),
    new AIMessage({ content: '', tool_calls: [call('x', 1)], invalid_tool_calls: [{ name: 'read', id: 'x', args: '!' }] }),
  ]) {
    assert.throws(() => checkModelToolCalls(message), ToolCallProtocolError);
  }
});

test('Responses recovery refuses partial output and contradictory completion signals', () => {
  const item = { type: 'function_call', id: 'fc_1', call_id: '', name: 'read', arguments: '{"n":1}' };
  for (const metadata of [
    { output: [{ type: 'reasoning', id: 'rs_1' }] },
    { output: [{ ...item, status: 'in_progress' }] },
    { output: [item], normalized_finish_reason: 'refusal' },
    { output: [item], status: 'incomplete' },
  ]) {
    const response = new AIMessage({
      content: [], tool_calls: [call('', 1)], response_metadata: { finish_reason: 'completed', ...metadata },
    });
    assert.throws(() => checkModelToolCalls(response), ToolCallProtocolError);
  }
  const mapped = new AIMessage({
    content: [], tool_calls: [call('', 1)],
    additional_kwargs: { __openai_function_call_ids__: { '': 'fc_1' } },
  });
  const result = checkModelToolCalls(mapped);
  assert.deepEqual(result.additional_kwargs.__openai_function_call_ids__, { [result.tool_calls![0].id!]: 'fc_1' });
});
