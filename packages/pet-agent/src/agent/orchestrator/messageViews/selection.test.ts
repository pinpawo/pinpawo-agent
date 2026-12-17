import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { xmlTextBlock } from '../../../prompts/xml';
import { createDeliveryResult, withDeliveryCalls } from '../../../testing/capabilityDelivery';
import { ENTRY_ROUTING_LANE, markToolResultAttachment, setAgentMessageMetadata } from '../../messages';
import { readCapabilityExecutionPairs } from '../executionMessages';
import { selectCapabilityMessages, selectEntryAnswerMessages } from './index';

test('Entry reports missing requests, incomplete dispatches and projected pairs using original IDs', () => {
  const secret = 'private briefing';
  const control = { lane: 'supervisor', runId: 'old' };
  const route = { lane: ENTRY_ROUTING_LANE, runId: 'old' };
  const name = 'delegate_capability';
  const messages = [
    setAgentMessageMetadata(new AIMessage({ id: 'hidden', content: secret }), control),
    setAgentMessageMetadata(new AIMessage({ id: 'route', content: '',
      tool_calls: [{ id: 'once', name: 'delegate_once', args: {} }] }), route),
    setAgentMessageMetadata(new ToolMessage({ id: 'routed', tool_call_id: 'once', content: secret }), route),
    new AIMessage({ content: '', tool_calls: [{ id: 'run', name, args: { briefing: secret } }] }),
    new ToolMessage({ name, tool_call_id: 'run', content: 'delivery' }),
    new ToolMessage({ id: 'orphan', name, tool_call_id: 'missing', content: secret }),
    new HumanMessage({ id: 'current', content: 'new request' }),
  ];
  const before = JSON.stringify(messages);
  const view = selectEntryAnswerMessages({ messages, runId: 'fresh' });
  assert.equal(JSON.stringify(messages), before);
  assert.equal(view.messages.length, 2);
  assert.ok(AIMessage.isInstance(view.messages[0]));
  assert.equal(view.messages[1], messages.at(-1));
  assert.deepEqual(view.diagnostics.selectedMessageIds, ['canonical:4', 'current']);
  assert.deepEqual(view.diagnostics.projected, [
    { kind: 'previous_execution', callMessageId: 'canonical:3', resultMessageId: 'canonical:4' },
  ]);
  assert.deepEqual(Object.fromEntries(view.diagnostics.excluded.map(({ messageId, reason }) => [messageId, reason])), {
    hidden: 'supervisor_not_selected', route: 'entry_request_missing', routed: 'entry_request_missing',
    'canonical:3': 'execution_projected', orphan: 'unpaired_execution',
  });
  assert.ok(!JSON.stringify(view).includes(secret));
});

test('Capability reports protocol order and pending calls without changing the Toolkit input', () => {
  const history = [
    new AIMessage({ id: 'reads', content: '', tool_calls: ['a', 'b'].map(id => ({ id, name: 'read', args: {} })) }),
    new ToolMessage({ id: 'first', tool_call_id: 'a', content: 'one' }),
    markToolResultAttachment(new HumanMessage({ id: 'attachment', content: 'linked data' }), 'a'),
    new ToolMessage({ id: 'second', tool_call_id: 'b', content: 'two' }),
    setAgentMessageMetadata(new AIMessage({ id: 'pending', content: '',
      tool_calls: [{ id: 'live', name: 'delegate_capability', args: {} }] }), { runId: 'run', source: 'supervisor' }),
  ];
  const view = selectCapabilityMessages({
    history, delegation: { runId: 'run', id: 'worker', userRequest: 'Check', task: 'Check', briefing: 'Verify' },
  });
  assert.deepEqual(view.messages.slice(0, -1), history);
  assert.deepEqual(view.canonicalMessages.slice(0, -1), history);
  assert.equal(view.messages.at(-1)?.id, 'briefing:worker');
  assert.deepEqual(view.diagnostics, {
    canonicalMessageCount: 5,
    selectedMessageIds: ['reads', 'first', 'second', 'attachment'],
    excluded: [{ messageId: 'pending', reason: 'tool_protocol' }],
    projected: [],
  });
});

test('Worker sees past deliveries and untagged errors as data, preserving current dispatches and canonical IDs', () => {
  const delivery = (runId: string) => withDeliveryCalls([createDeliveryResult({
    id: `result:${runId}`, sourceLane: 'capability:general', delegationId: `job:${runId}`, runId,
    deliveryId: `delivery:${runId}`, task: 'Inspect records', result: `record:${runId}`, createdAt: '2026-01-01T00:00:00Z',
  })]);
  const name = 'delegate_capability';
  const prior = Array.from({ length: 23 }, (_, i) => delivery(`past-${i}`));
  const errors = Array.from({ length: 3 }, (_, i) => [
    new AIMessage({ id: `failed:${i}`, content: '', tool_calls: [
      { id: 'call:delivery:current', name, args: { briefing: 'old brief' } },
    ], additional_kwargs: { reasoning_content: 'hidden reasoning' } }),
    new ToolMessage({ id: `error:${i}`, name, tool_call_id: 'call:delivery:current', status: 'error', content: `failure-${i}` }),
  ]);
  const current = delivery('current');
  const previous = [...prior, ...errors];
  const history = [...previous.flat(), ...current];
  const before = JSON.stringify(history);
  const view = selectCapabilityMessages({ history,
    delegation: { runId: 'current', id: 'worker', userRequest: 'Inspect', task: 'Inspect', briefing: 'Verify' } });

  assert.equal(JSON.stringify(history), before);
  assert.deepEqual(view.canonicalMessages.slice(0, -1), history);
  assert.equal(view.canonicalMessages.at(-1), view.messages.at(-1));
  assert.deepEqual(view.priorDeliveries.map(d => d.deliveryId),
    [...prior.map((_, i) => `delivery:past-${i}`), 'delivery:current']);
  assert.deepEqual(readCapabilityExecutionPairs(view.messages).map(p => p.call.id), ['call:delivery:current']);
  assert.deepEqual(view.messages.slice(-3, -1), current);
  for (const [index, [, receipt]] of previous.entries()) {
    const data = view.messages[index];
    assert.ok(AIMessage.isInstance(data) && ToolMessage.isInstance(receipt));
    assert.deepEqual(data.tool_calls, []);
    assert.deepEqual(data.additional_kwargs, { reasoning_content: '' });
    assert.equal(data.text, xmlTextBlock('previous_execution', receipt.text, ` role="data" status="${receipt.status}"`));
  }
  assert.deepEqual(view.diagnostics, {
    canonicalMessageCount: history.length,
    selectedMessageIds: [...previous.map(([, result]) => result.id), ...current.map(m => m.id)],
    projected: previous.map(([call, result]) => ({
      kind: 'previous_execution', callMessageId: call.id, resultMessageId: result.id,
    })),
    excluded: previous.map(([call]) => ({ messageId: call.id, reason: 'execution_projected' })),
  });
});
