import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { ENTRY_ROUTING_LANE, markToolResultAttachment, setAgentMessageMetadata } from '../../messages';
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
    new AIMessage({ id: 'pending', content: '', tool_calls: [{ id: 'live', name: 'delegate_capability', args: {} }] }),
  ];
  const view = selectCapabilityMessages({
    history, delegation: { runId: 'run', id: 'worker', userRequest: 'Check', task: 'Check', briefing: 'Verify' },
  });
  assert.deepEqual(view.messages.slice(0, -1), history);
  assert.equal(view.messages.at(-1)?.id, 'briefing:worker');
  assert.deepEqual(view.diagnostics, {
    canonicalMessageCount: 5,
    selectedMessageIds: ['reads', 'first', 'second', 'attachment'],
    excluded: [{ messageId: 'pending', reason: 'tool_protocol' }],
    projected: [],
  });
});
