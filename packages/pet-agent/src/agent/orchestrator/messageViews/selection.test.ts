import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { xmlTextBlock } from '../../../prompts/xml';
import { createDeliveryResult, withDeliveryCalls } from '../../../testing/capabilityDelivery';
import { createEntryGoal, ENTRY_ROUTING_LANE, markToolResultAttachment, setAgentMessageMetadata } from '../../messages';
import { createWorkQueue } from '../../workQueue/queue';
import { readCapabilityExecutionPairs } from '../executionMessages';
import { CapabilityUnavailableError, recoverCapabilityError } from '../runtime/capabilityError';
import { buildRunStateReset } from '../state';
import { selectCapabilityMessages, selectEntryAnswerMessages, selectSupervisorMessages } from './index';

for (const mode of ['entry', 'boundary'] as const) {
  test(`Supervisor ${mode} reads native Worker turns in range without a main receipt or work item`, () => {
    const scope = { lane: 'evidence', threadId: 'thread', runId: 'current', capability: 'general',
      workItemId: 'old-1', delegationId: 'worker' };
    const messages = [
      setAgentMessageMetadata(new AIMessage({ id: 'past', content: 'Old' }), { ...scope, runId: 'past' }),
      setAgentMessageMetadata(new AIMessage({ id: 'note', content: 'Verify',
        tool_calls: [{ name: 'read', id: 'call', args: {} }] }), scope),
      setAgentMessageMetadata(new ToolMessage({ id: 'result', name: 'read', tool_call_id: 'call', content: '37' }), scope),
      setAgentMessageMetadata(new AIMessage({ id: 'report', content: 'Verified 37' }), scope),
    ];
    const view = selectSupervisorMessages({
      mode, runId: 'current', threadId: 'thread', inputId: randomUUID(), messages,
      workQueue: { idPrefix: 'new', items: [] },
      catalog: { registryDigest: 'test', capabilityNames: ['general'], entries: [] },
      capabilityDisclosure: { registryDigest: 'test', disclosedCapabilityNames: [] },
    });
    assert.deepEqual(view.messages.map(message => message.id), ['note', 'result', 'report']);
    assert.equal((view.messages[1] as ToolMessage).tool_call_id, 'call');
  });

  test(`Supervisor ${mode} projects a prior rejected delegation without replaying plan goals`, () => {
    const old = buildRunStateReset();
    const task = { id: 'queue-1', capability: 'general', objective: randomUUID(), status: 'pending' as const };
    const workQueue = { idPrefix: 'queue', items: [task] };
    const call = setAgentMessageMetadata(new AIMessage({ id: randomUUID(), content: '',
      tool_calls: [{ id: randomUUID(), name: 'delegate_capability', args: { item: task.id } }],
    }), { runId: old.runId, source: 'supervisor' });
    const error = new CapabilityUnavailableError(task.id);
    const recovery = recoverCapabilityError({
      ...old, messages: [call], workQueue, workQueueRunId: old.runId, sessionToolAuthorizations: { generation: '', records: [] },
    }, { node: 'capability', error });
    assert.ok(recovery?.update && 'messages' in recovery.update);
    const [receipt] = recovery.update.messages;
    receipt.id = randomUUID();
    // A real delivery can also contain arbitrary goal-shaped user data.
    const successReceipt = createDeliveryResult({
      id: randomUUID(), sourceLane: 'capability:general', delegationId: randomUUID(), runId: old.runId,
      task: randomUUID(), result: JSON.stringify({ plan: { goal: randomUUID() } }),
      createdAt: '2026-01-01T00:00:00Z',
    });
    const [success] = withDeliveryCalls([successReceipt]);
    const history = [success, successReceipt, call, receipt];
    const canonical = JSON.stringify(history);
    const runId = randomUUID();
    const view = selectSupervisorMessages({
      mode, runId, inputId: randomUUID(), messages: history,
      workQueue, catalog: { registryDigest: 'test', capabilityNames: [], entries: [] },
      capabilityDisclosure: { registryDigest: 'test', disclosedCapabilityNames: [] },
    });
    const worker = selectCapabilityMessages({ history,
      delegation: { runId, id: randomUUID(), task: randomUUID(), briefing: '' },
    });
    assert.equal(JSON.stringify(history), canonical);
    assert.deepEqual(JSON.parse(receipt.text), { error: error.message, item: task.id });
    assert.deepEqual(worker.canonicalMessages, history);
    const data = (text: string, status: 'success' | 'error') =>
      xmlTextBlock('previous_execution', text, ` role="data" status="${status}"`);
    const originalDelivery = data(successReceipt.text, 'success');
    assert.deepEqual(worker.messages.map(m => m.text), [originalDelivery, data(receipt.text, 'error')]);
    assert.deepEqual(view.diagnostics.projected, [
      { kind: 'previous_execution', callMessageId: success.id, resultMessageId: successReceipt.id },
      { kind: 'previous_execution', callMessageId: call.id, resultMessageId: receipt.id },
    ]);
    assert.ok(view.messages.every(AIMessage.isInstance));
    assert.deepEqual(view.messages.map(m => m.text), [
      originalDelivery,
      data(receipt.text, 'error'),
    ]);
  });
}

test('Entry reports earlier routes, incomplete dispatches and projected pairs using original IDs', () => {
  const secret = 'private briefing';
  const control = { lane: 'supervisor', runId: 'old' };
  const route = { lane: ENTRY_ROUTING_LANE, runId: 'old' };
  const name = 'delegate_capability';
  const messages = [
    setAgentMessageMetadata(new AIMessage({ id: 'hidden', content: secret }), control),
    setAgentMessageMetadata(new AIMessage({ id: 'route', content: '',
      tool_calls: [{ id: 'once', name: 'delegate_once', args: {} }] }), route),
    setAgentMessageMetadata(new ToolMessage({ id: 'routed', tool_call_id: 'once', content: secret }), route),
    new AIMessage({ content: '', tool_calls: [{ id: 'run', name, args: { item: 'queue-1', briefing: secret } }] }),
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
    hidden: 'supervisor_not_selected', route: 'scope_mismatch', routed: 'scope_mismatch',
    'canonical:3': 'execution_projected', orphan: 'unpaired_execution',
  });
  assert.ok(!JSON.stringify(view).includes(secret));
});

test('Worker goal context keeps its ID and position without entering the Toolkit or briefing', () => {
  const goal = createEntryGoal('old', randomUUID() + ']]> end');
  const request = new HumanMessage({ id: 'user', content: 'Continue' });
  const history = [goal, request];
  const before = JSON.stringify(history);
  const view = selectCapabilityMessages({
    history, delegation: { runId: 'new', id: 'worker', task: 'Inspect', briefing: 'Verify' },
  });
  assert.deepEqual(view.canonicalMessages, [request]);
  assert.deepEqual(view.diagnostics.selectedMessageIds, [goal.id, request.id]);
  assert.deepEqual(view.messages.map(m => m.id), [goal.id, request.id]);
  assert.ok(view.messages[0].text.includes(goal.text.replace(']]>', ']]]]><![CDATA[>')));
  assert.equal(view.briefing.text.includes(goal.text.split(']]>')[0]), false);
  assert.equal(JSON.stringify(history), before);
});

test('Capability reports protocol order and pending calls without changing the Toolkit input', () => {
  const history = [
    new AIMessage({ id: 'reads', content: '', tool_calls: ['a', 'b'].map(id => ({ id, name: 'read', args: {} })) }),
    new ToolMessage({ id: 'first', tool_call_id: 'a', content: 'one' }),
    markToolResultAttachment(new HumanMessage({ id: 'attachment', content: 'linked data' }), 'a'),
    new ToolMessage({ id: 'second', tool_call_id: 'b', content: 'two' }),
    setAgentMessageMetadata(new AIMessage({ id: 'pending', content: '',
      tool_calls: [{ id: 'live', name: 'delegate_capability', args: { item: 'queue-1' } }] }), { runId: 'run', source: 'supervisor' }),
  ];
  const view = selectCapabilityMessages({
    history, delegation: { runId: 'run', id: 'worker', task: 'Check', briefing: 'Verify' },
  });
  assert.deepEqual(view.messages, history);
  assert.deepEqual(view.canonicalMessages, history);
  assert.equal(view.briefing.id, 'briefing:worker');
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
    task: 'Inspect records', result: `record:${runId}`, createdAt: '2026-01-01T00:00:00Z',
  })]);
  const name = 'delegate_capability';
  const prior = Array.from({ length: 23 }, (_, i) => delivery(`past-${i}`));
  const errors = Array.from({ length: 3 }, (_, i) => [
    new AIMessage({ id: `failed:${i}`, content: '', tool_calls: [
      { id: 'call:result:current', name, args: { briefing: 'old brief' } },
    ], additional_kwargs: { reasoning_content: 'hidden reasoning' } }),
    new ToolMessage({ id: `error:${i}`, name, tool_call_id: 'call:result:current', status: 'error', content: `failure-${i}` }),
  ]);
  const current = delivery('current');
  const previous = [...prior, ...errors];
  const history = [...previous.flat(), ...current];
  const before = JSON.stringify(history);
  const view = selectCapabilityMessages({ history,
    delegation: { runId: 'current', id: 'worker', task: 'Inspect', briefing: 'Verify' } });

  assert.equal(JSON.stringify(history), before);
  assert.deepEqual(view.canonicalMessages, history);
  assert.deepEqual(readCapabilityExecutionPairs(view.messages).map(p => p.call.id), ['call:result:current']);
  assert.deepEqual(view.messages.slice(-2), current);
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

function workerExecution(runId: string, workItemId: string, summarized = false) {
  const delegationId = 'job-' + runId;
  const pair = withDeliveryCalls([createDeliveryResult({
    id: 'receipt-' + runId, workItemId, sourceLane: 'capability:general', delegationId, runId,
    task: 'Inspect', result: runId, createdAt: '2026-01-01T00:00:00Z',
  })]);
  if (summarized) for (const message of pair) setAgentMessageMetadata(message, { compaction: 'summarized' });
  const report = setAgentMessageMetadata(new AIMessage({ id: 'report-' + runId, content: runId }), {
    lane: 'evidence', threadId: 'thread', capability: 'general', runId, workItemId, delegationId,
  });
  return [...pair, report];
}

test('Supervisor selects examples at entry and only retained work on an ordinary Worker return', () => {
  const example = { lane: 'supervisor', runId: 'example' };
  const messages = [
    ...workerExecution('retired', 'q-1', true),
    ...workerExecution('first', 'q-1'), ...workerExecution('second', 'q-1'),
    ...workerExecution('finished', 'q-2'), ...workerExecution('cancelled', 'q-3'),
    setAgentMessageMetadata(new AIMessage({ id: 'plan', content: '',
      tool_calls: [{ name: 'update_plan', id: 'edit', args: {} }] }), example),
    setAgentMessageMetadata(new ToolMessage({ id: 'saved', name: 'update_plan', tool_call_id: 'edit', content: 'ok' }), example),
    ...workerExecution('example', 'q-4'), ...workerExecution('current', 'q-1'),
  ];
  const input = {
    runId: 'current', threadId: 'thread', inputId: randomUUID(), messages,
    workQueue: { idPrefix: 'q', nextSerial: 5,
      items: (['pending', 'completed', 'superseded'] as const).map((status, i) =>
        ({ id: 'q-' + (i + 1), status, capability: 'general', objective: 'Inspect' })) },
    catalog: { registryDigest: 'test', capabilityNames: ['general'], entries: [] },
    capabilityDisclosure: { registryDigest: 'test', disclosedCapabilityNames: [] },
  };
  function check(mode: 'entry' | 'boundary', replay: string[], history: string[]) {
    const view = selectSupervisorMessages({ ...input, mode });
    assert.deepEqual(view.directReadRunIds, new Set(replay));
    assert.deepEqual(readCapabilityExecutionPairs(view.messages).map(p => p.metadata.runId), replay);
    assert.deepEqual(view.messages.filter(m => m.id?.startsWith('report-')).map(m => m.text), replay);
    assert.deepEqual(view.history.map(r => r.metadata.runId), history);
    assert.equal(view.messages.some(m => m.id === 'plan'), mode === 'entry');
  }
  check('entry', ['example', 'current'], ['retired', 'first', 'second', 'finished', 'cancelled']);
  check('boundary', ['first', 'second', 'finished', 'current'], ['retired', 'cancelled', 'example']);
});

test('continue reads Evidence for the entire adopted queue without restoring summarized calls or past controls', () => {
  const queue = createWorkQueue('work-list');
  const [done, pending, cancelled] = queue.apply({
    add: ['First', 'Second', 'Third'].map(objective => ({ capability: 'general', objective })),
  });
  queue.apply({ complete: [done.id], remove: [cancelled.id] });
  const workQueue = queue.snapshot({ pendingOnly: true });
  const messages = [
    ...workerExecution('older', 'other-1', true),
    ...workerExecution('done', done.id, true),
    ...workerExecution('before', pending.id, true),
    ...workerExecution('cancelled', cancelled.id),
    setAgentMessageMetadata(new AIMessage({ id: 'past-control', content: 'Previous step' }),
      { lane: 'supervisor', runId: 'done' }),
    setAgentMessageMetadata(new ToolMessage({ name: 'continue', tool_call_id: 'route', content: 'ok' }),
      { runId: 'current', lane: ENTRY_ROUTING_LANE }),
    ...workerExecution('current', pending.id),
  ];
  const input = {
    mode: 'boundary' as const, runId: 'current', threadId: 'thread', inputId: randomUUID(), messages, workQueue,
    catalog: { registryDigest: 'test', capabilityNames: ['general'], entries: [] },
    capabilityDisclosure: { registryDigest: 'test', disclosedCapabilityNames: [] },
  };
  const view = selectSupervisorMessages(input);
  const runs = ['done', 'before', 'cancelled', 'current'];
  assert.deepEqual(view.directReadRunIds, new Set(runs));
  assert.deepEqual(view.messages.filter(m => m.id?.startsWith('report-')).map(m => m.text), runs);
  assert.deepEqual(readCapabilityExecutionPairs(view.messages).map(pair => pair.metadata.runId), ['cancelled', 'current']);
  assert.equal(view.messages.some(m => m.id === 'past-control'), false);
  assert.deepEqual(view.history.map(row => row.metadata.runId), ['older']);
  assert.deepEqual(createWorkQueue(workQueue).list(), [pending]);
});

test('only an accepted continue for this run expands the range to previously allocated item IDs', () => {
  const past = ['work-list-1', 'work-list-02', 'work-list-4', 'work-list-5', 'work-list-old-1']
    .flatMap(id => workerExecution(id, id, true));
  const route = (name: string, runId = 'now', status: 'success' | 'error' = 'success') =>
    setAgentMessageMetadata(new ToolMessage({ name, status, tool_call_id: 'route', content: 'handoff' }),
      { runId, lane: ENTRY_ROUTING_LANE });
  function scope(...receipts: BaseMessage[]) {
    return selectSupervisorMessages({
      mode: 'boundary', runId: 'now', inputId: 'step', messages: [...past, ...receipts],
      workQueue: { idPrefix: 'work-list', nextSerial: 5, items: [
        { id: 'work-list-3', capability: 'general', objective: 'Inspect', status: 'pending' },
      ] },
      catalog: { registryDigest: 'test', capabilityNames: ['general'], entries: [] },
      capabilityDisclosure: { registryDigest: 'test', disclosedCapabilityNames: [] },
    }).directReadRunIds;
  }
  assert.deepEqual(scope(route('continue')), new Set(['now', 'work-list-1', 'work-list-4']));
  assert.deepEqual(scope(route('continue', 'now', 'error')), new Set(['now']));
  assert.deepEqual(scope(route('continue', 'past')), new Set(['now']));
  assert.deepEqual(scope(route('continue'), route('plan_request')), new Set(['now']));
  assert.deepEqual(scope(route('delegate_once')), new Set(['now']));
});
