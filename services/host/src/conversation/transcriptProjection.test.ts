import {
  createCapabilityExecutionMessage, createDeliveryResult, createRejectedCapabilityExecutionMessage, withDeliveryCalls,
} from '@pinpawo/pet-agent/testing';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import { stampAgentMessageCreatedAt } from '@pinpawo/pet-agent';
import { createContextCompactionMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { createEntryGoal, ENTRY_ROUTING_LANE, setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import {
  readTuiCheckpointInputModalities,
  readTuiCheckpointMessages,
  readTuiCheckpointTokenUsage,
  summarizeTuiCheckpointMessages,
} from './transcriptProjection';
import { createLocalChatHumanMessage } from '../agent/chatMessageInput';

test('readTuiCheckpointMessages keeps visible conversation and delegations without replaying Capability deliveries', () => {
  const userMessage = stampAgentMessageCreatedAt(
    new HumanMessage(' hello '),
    '2026-06-01T01:00:00.000Z',
  );
  const assistantMessage = stampAgentMessageCreatedAt(
    new AIMessage('assistant reply'),
    '2026-06-01T01:00:01.000Z',
  );
  const messages = readTuiCheckpointMessages([
    new SystemMessage('system'),
    userMessage,
    new AIMessage({
      content: 'subagent hidden',
      additional_kwargs: { pinpawo: { lane: 'subagent' } },
    }),
    ...withDeliveryCalls([createDeliveryResult({ sourceLane: 'capability:general', delegationId: 'delegation-1',
      runId: 'run-1', id: 'receipt-1', task: 'Close issue', result: 'internal delivery result', createdAt: '2026-06-01T01:00:00.000Z' })]),
    assistantMessage,
  ]);

  assert.deepEqual(messages, [
    { role: 'user', text: 'hello', createdAt: '2026-06-01T01:00:00.000Z' },
    { id: 'request:receipt-1', role: 'assistant', text: '', createdAt: '2026-06-01T01:00:00.000Z', runId: 'run-1', toolCalls: [{ id: 'call:receipt-1',
      name: 'delegate_capability', args: { item: 'delegation-1', briefing: 'Fixture plan' }, status: 'completed' }] },
    { role: 'assistant', text: 'assistant reply', createdAt: '2026-06-01T01:00:01.000Z' },
  ]);
});

test('readTuiCheckpointMessages hides paired, private and unmatched Capability deliveries', () => {
  const execution = { workItemId: 'task-1', delegationId: 'delegation-1', capability: 'general',
    task: 'Inspect files', briefing: 'Execute the confirmed task.' };
  const metadata = { runId: 'run-1' };
  const args = { item: execution.workItemId, briefing: execution.briefing };
  const call = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
    id: 'dispatch-1', name: 'delegate_capability', args,
  }] }), { ...metadata, source: 'supervisor' });
  const result = createCapabilityExecutionMessage({ callId: 'dispatch-1', execution, metadata,
    result: { status: 'returned', delivery: { task: execution.task,
      text: 'Verified delivery', scope: { ...metadata, delegationId: execution.delegationId, lane: 'capability:general' } } } });
  // The delegation is the call itself; its delivery never replays as text.
  const delegation = (status: 'running' | 'completed') => ({ role: 'assistant', text: '', runId: 'run-1', toolCalls: [{
    id: 'dispatch-1', name: 'delegate_capability', args, status }] });
  assert.deepEqual(readTuiCheckpointMessages([call, result]), [delegation('completed')]);
  assert.deepEqual(readTuiCheckpointMessages([result]), []);
  const privateResult = setAgentMessageMetadata(new ToolMessage({ ...result, tool_call_id: 'dispatch-1' }), { lane: 'capability:general' });
  assert.deepEqual(readTuiCheckpointMessages([call, privateResult]), [delegation('running')]);
  const before = result.content;
  assert.deepEqual(readTuiCheckpointMessages([call, result, new AIMessage('Verified delivery')]), [
    delegation('completed'),
    { role: 'assistant', text: 'Verified delivery' },
  ]);
  assert.equal(result.content, before);
});

test('checkpoint display shows the completed Entry route without duplicating the goal as user input', () => {
  const routing = { lane: ENTRY_ROUTING_LANE, runId: 'entry-run' };
  const goal = 'Verify the earlier inspection.';
  const call = setAgentMessageMetadata(new AIMessage({ id: 'route-message', content: '',
    tool_calls: [{ id: 'route', name: 'plan_request', args: { goal } }],
  }), routing);
  const receipt = setAgentMessageMetadata(new ToolMessage({
    name: 'plan_request', tool_call_id: 'route', content: 'Routed.',
  }), routing);
  assert.deepEqual(readTuiCheckpointMessages([call, receipt, createEntryGoal(routing.runId, goal)]), [{
    id: 'route-message', role: 'assistant', text: '', runId: 'entry-run',
    toolCalls: [{ id: 'route', name: 'plan_request', args: { goal }, status: 'completed' }],
  }]);
});

test('a snapshot between Supervisor handoff and fan-out omits the temporary batch', () => {
  const batch = setAgentMessageMetadata(new AIMessage({ id: 'batch', content: 'Dispatching.',
    tool_calls: ['a', 'b'].map(id => ({ id, name: 'delegate_capability', args: { item: id } })),
  }), { runId: 'run', source: 'supervisor' });
  assert.deepEqual(readTuiCheckpointMessages([batch]), []);
});

test('a later receipt with a reused call ID never rewrites a settled call', () => {
  const call = (id: string) => new AIMessage({ id, content: '',
    tool_calls: [{ id: 'lookup', name: 'read', args: {} }],
  });
  const messages = readTuiCheckpointMessages([
    call('first'), new ToolMessage({ tool_call_id: 'lookup', content: 'ok' }),
    call('second'), new ToolMessage({ tool_call_id: 'lookup', content: 'unavailable', status: 'error' }),
  ]);
  assert.deepEqual(messages.map(m => [m.id, m.toolCalls?.[0].status, m.toolCalls?.[0].error]),
    [['first', 'completed', undefined], ['second', 'failed', 'unavailable']]);
});

test('readTuiCheckpointMessages hides internal Capability transcript messages', () => {
  const messages = readTuiCheckpointMessages([
    new HumanMessage('real user turn'),
    new HumanMessage({
      content: 'subagent lane echo',
      additional_kwargs: { pinpawo: { lane: 'capability:general' } },
    }),
  ]);

  assert.deepEqual(messages, [{ role: 'user', text: 'real user turn' }]);
});

test('readTuiCheckpointMessages names messages by checkpoint id and hides compaction summaries', () => {
  const messages = readTuiCheckpointMessages([
    new HumanMessage({ id: 'human-1', content: 'real user turn' }),
    createContextCompactionMessage('earlier context', 2),
    new AIMessage({ id: 'ai-1', content: 'reply' }),
  ]);

  assert.deepEqual(messages, [
    { id: 'human-1', role: 'user', text: 'real user turn' },
    { id: 'ai-1', role: 'assistant', text: 'reply' },
  ]);
});

test('readTuiCheckpointMessages uses attachment display metadata instead of local paths', () => {
  const messages = readTuiCheckpointMessages([
    createLocalChatHumanMessage('review this', [{
      id: 'attachment-1',
      source: 'local-path',
      kind: 'file',
      path: '/Users/example/private/spec.md',
      name: 'spec.md',
    }]),
  ]);

  assert.equal(messages.length, 1);
  assert.equal(
    messages[0]?.text,
    'review this\n\nAttachments:\n- file: spec.md',
  );
  assert.doesNotMatch(messages[0]?.text ?? '', /Users\/example/);
});

test('checkpoint modalities normalize standard and legacy image blocks', () => {
  const standard = new HumanMessage({
    content: [{
      type: 'image',
      mimeType: 'image/png',
      data: Buffer.from('standard').toString('base64'),
    }],
  });
  const legacy = new HumanMessage({
    content: [{
      type: 'image_url',
      image_url: {
        url: `data:image/png;base64,${Buffer.from('legacy').toString('base64')}`,
      },
    }],
  });

  assert.deepEqual(readTuiCheckpointInputModalities([standard]), ['text', 'image']);
  assert.deepEqual(readTuiCheckpointInputModalities([legacy]), ['text', 'image']);
  assert.deepEqual(
    readTuiCheckpointInputModalities([new HumanMessage('text only'), setAgentMessageMetadata(standard, {
      lane: 'capability:general', runId: 'run', delegationId: 'worker', toolResultAttachmentCallId: 'read-image',
    })]),
    ['text'],
  );
});

test('checkpoint usage counts Worker receipts once and tracks the main context window', () => {
  const usage = readTuiCheckpointTokenUsage([
    new HumanMessage('hello'),
    new AIMessage({
      content: '',
      usage_metadata: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    }),
    new AIMessage({
      content: 'answer',
      usage_metadata: { input_tokens: 15, output_tokens: 3, total_tokens: 18 },
    }),
    new AIMessage({
      content: 'hidden lane',
      additional_kwargs: { pinpawo: { lane: 'supervisor', runId: 'run' } },
      usage_metadata: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
    }),
    new AIMessage({
      content: '', additional_kwargs: { pinpawo: { lane: 'capability:general', runId: 'run', delegationId: 'worker' } },
      usage_metadata: { input_tokens: 23, output_tokens: 7, total_tokens: 30 },
    }),
    new ToolMessage({
      content: 'Worker result', name: 'delegate_capability', tool_call_id: 'execute',
      additional_kwargs: { pinpawo: { capabilityTokenUsage: { inputTokens: 23, outputTokens: 7, totalTokens: 30 } } },
    }),
  ]);

  assert.deepEqual(usage, {
    inputTokens: 148,
    outputTokens: 62,
    totalTokens: 210,
    incomplete: true,
    latestInputTokens: 15,
    source: 'provider',
    scope: 'session',
  });
});

test('summarizeTuiCheckpointMessages derives title from first user message', () => {
  const summary = summarizeTuiCheckpointMessages([
    { role: 'assistant', text: '先回答' },
    { role: 'user', text: '  标题   带   空格  ' },
  ], '2026-06-02T00:00:00.000Z');

  assert.deepEqual(summary, {
    title: '标题 带 空格',
    messageCount: 2,
    updatedAt: '2026-06-02T00:00:00.000Z',
  });
  assert.equal(summarizeTuiCheckpointMessages([], '2026-06-02T00:00:00.000Z').title, '空会话');
});

test('reply references contain only preceding paired deliveries from its own run, and survive replay', () => {
  const delivery = (runId: string, id: string) => withDeliveryCalls([createDeliveryResult({
    sourceLane: 'capability:general', delegationId: `delegation-${id}`, runId,
    id, task: `Task ${id}`, result: `Evidence ${id}`, createdAt: '2026-09-27T00:00:00Z',
  })]);
  const metadata = { runId: 'current' };
  const reply = setAgentMessageMetadata(new AIMessage('final reply'), metadata);
  const messages = [
    ...delivery('old', 'old'), ...delivery('current', 'one'), ...delivery('current', 'two'),
    ...withDeliveryCalls([
      createCapabilityExecutionMessage({ callId: 'no-output', metadata,
        execution: { workItemId: 'item', delegationId: 'attempt', capability: 'general', task: 'Inspect', briefing: '' },
        result: { status: 'missing_deliverable', delivery: null } }),
      createRejectedCapabilityExecutionMessage({ callId: 'unavailable', metadata, workItemId: 'item', content: 'Unavailable.' }),
    ]),
    reply, ...delivery('current', 'future'),
  ];
  const projected = readTuiCheckpointMessages(messages);
  const final = projected.find(message => message.text === 'final reply');
  assert.deepEqual(final?.resultReferences, [
    { id: 'one', title: 'Task one', text: 'Evidence one' },
    { id: 'two', title: 'Task two', text: 'Evidence two' },
  ]);
  assert.equal(projected.some(message => message.text === 'Evidence one'), false);
  assert.deepEqual(readTuiCheckpointMessages(messages), projected);
});

test('checkpoint projection reads only normalized text from native multi-block assistant replies', () => {
  const reply = new AIMessage({ id: 'native-reply', content: [
    { type: 'text', text: 'Hello' },
    { type: 'thinking', thinking: 'private reasoning', signature: 'signature' },
    { type: 'text', text: ' world' },
  ] });
  assert.equal(reply.text, 'Hello world');
  assert.deepEqual(readTuiCheckpointMessages([reply]), [
    { id: 'native-reply', role: 'assistant', text: 'Hello world' },
  ]);
});

test('checkpoint projection preserves each reply’s selected deliverables without reselecting historical executions', () => {
  const first = new AIMessage({ id: 'reply-1', content: 'First result', additional_kwargs: {
    pinpawo: { runId: 'run-1' }, deliverables: [{ uri: 'artifact://workspace/session/first.txt', title: 'First' }],
  } });
  const second = new AIMessage({ id: 'reply-2', content: 'Second result', additional_kwargs: {
    pinpawo: { runId: 'run-2' }, deliverables: [{ uri: 'https://example.test/result' }],
  } });
  const projected = readTuiCheckpointMessages([first, new HumanMessage('next'), second]);
  assert.deepEqual(projected.filter(message => message.role === 'assistant').map(message => message.deliverables), [
    [{ uri: 'artifact://workspace/session/first.txt', title: 'First' }], [{ uri: 'https://example.test/result' }],
  ]);
  assert.equal(first.text, 'First result');
});
