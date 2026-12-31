import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { convertToOpenAITool } from '@langchain/core/utils/function_calling';
import { createDeliveryResult, withDeliveryCalls } from '../../../../testing/capabilityDelivery';
import {
  queryAgentMessages, setAgentMessageMetadata, type DelegationMessageScope,
} from '../../../messages';
import { createWorkQueue, type WorkQueue } from '../../../workQueue/queue';
import {
  createCapabilityExecutionMessage, createRejectedCapabilityExecutionMessage, readCapabilityExecutions,
} from '../../executionMessages';
import { supervisorHistory } from '../../messageViews/supervisorEvidence';
import {
  collectWorkerEvidence, createEvidenceReader, evidenceMessages, type HistoryQuery, type ProgressRecord,
} from '../../../messages/evidence';
import { fitHistoryResults } from '../workMessages';
import { createHistoryTools } from './queryAgentMessages';

const scope: DelegationMessageScope = { lane: 'capability:review', runId: 'run', delegationId: 'inspect' };
const inspect = (file: string, id: string) => ({ name: 'inspect', args: { file }, id });
const body = (file: string, id: string) => new ToolMessage({ name: 'inspect', tool_call_id: id, content: file });

function historyTools(input: Parameters<typeof createHistoryTools>[0], directReadRunIds = new Set([input.runId])) {
  return createHistoryTools(input, supervisorHistory(readCapabilityExecutions(input.messages), directReadRunIds));
}

function bindHistory(input: Parameters<typeof createHistoryTools>[0], queue: WorkQueue, directReadRunIds?: Set<string>) {
  const { queryAgentMessages: tool } = historyTools(input, directReadRunIds);
  assert.ok(tool);
  const query = (filter: HistoryQuery) => tool.invoke(filter, { configurable: {}, state: { workQueue: queue.snapshot() } });
  return { tool, query };
}

function history(current: BaseMessage[], text = 'Done.') {
  const { runId, delegationId } = scope;
  const queue = createWorkQueue('work');
  const [item] = queue.apply({ add: [{ capability: 'review', objective: 'Review' }] });
  const request = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [
    { name: 'delegate_capability', id: 'dispatch', args: { item: item.id } },
  ] }), { runId, source: 'supervisor' });
  const execution = { workItemId: item.id, delegationId, capability: item.capability, task: item.objective, briefing: '' };
  const delivery = text ? { task: 'Review', text, scope } : null;
  const receipt = createCapabilityExecutionMessage({
    callId: 'dispatch', metadata: { runId }, execution,
    result: { status: 'returned', delivery },
  });
  const rows = [...current, new AIMessage(text)].map((m, i) => {
    m.id = 'native-' + i;
    return setAgentMessageMetadata(m, scope);
  });
  const evidence = collectWorkerEvidence(rows, scope);
  const published = evidenceMessages(execution, 'thread', { status: 'returned', delivery, deliverables: [], evidence });
  const input = { runId: 'next', threadId: 'thread', messages: [request, receipt, ...published],
    catalog: { capabilityNames: ['review'], entries: [], registryDigest: 'registry' } };
  return { ...bindHistory(input, queue), input, queue, item, published };
}

function notes(records: ProgressRecord[]) {
  return records.map(({ message, results }) => ({ message, results }));
}

test('each history filter exposes its own type in the provider tool schema', () => {
  const { tool } = history([]);
  const schema = convertToOpenAITool(tool).function.parameters;
  assert.ok(schema && 'properties' in schema);
  const fields = schema.properties as Record<string, { type: string; minimum?: number }>;
  for (const key of ['message_id', 'work_item_id', 'delegation_id', 'run_id', 'capability', 'text_search']) {
    assert.equal(fields[key].type, 'string');
  }
  assert.equal(fields.text_offset.type, 'integer');
  assert.equal(fields.text_offset.minimum, 0);
});

test('an oversized delivery can be read by message_id within the Supervisor lookup budget', async () => {
  const prefix = 'a'.repeat(32_000);
  const text = prefix + 'receipt K-145' + 'b'.repeat(32_000);
  const { tool, query } = history([], text);
  const first = await query({ detail: 'full', kind: 'delivery' });
  const [{ message_id, next_text_offset, text_length }] = JSON.parse(first).records;
  assert.equal(next_text_offset, 4096);
  assert.equal(text_length, text.length);
  const middle = await query({ message_id, text_offset: prefix.length });
  const [record] = JSON.parse(middle).records;
  assert.equal(record.delivery.text, text.slice(prefix.length, record.next_text_offset));
  assert.equal(record.text_offset, prefix.length);
  const hit = await query({ message_id, text_search: 'receipt' });
  const [found] = JSON.parse(hit).records;
  assert.ok(found.delivery.text.includes('receipt K-145'));
  assert.equal(found.delivery.text, text.slice(found.text_offset, found.next_text_offset));
  const miss = await query({ message_id, text_search: 'receipt', text_offset: found.next_text_offset });
  assert.equal(JSON.parse(miss).total, 0);
  const request = { systemMessage: new SystemMessage('Inspect a receipt.'), tools: [] };
  for (const content of [text, first, middle, hit]) {
    const messages = [new ToolMessage({ content, tool_call_id: 'read', name: tool.name })];
    fitHistoryResults(messages, request, 4096);
    assert.equal(messages[0].status === 'error', content === text);
  }
});

test('progress keeps same-batch order with reversed returns and later re-use of a call ID', async () => {
  const { query } = history([
    new AIMessage({ content: 'Parallel', tool_calls: [inspect('A', '1'), inspect('B', '2')] }),
    body('B', '2'), body('A', '1'),
    new AIMessage({ content: 'Next', tool_calls: [inspect('C', '1')] }), body('C', '1'),
  ]);
  const { records } = JSON.parse(await query({ kind: 'progress', detail: 'full' }));
  assert.ok(records.every((record: { period: string }) => record.period === 'previous'));
  assert.deepEqual(notes(records), [
    { message: { type: 'ai', content: 'Parallel', tool_calls: [inspect('A', '1'), inspect('B', '2')] }, results: [
      { type: 'tool', name: 'inspect', tool_call_id: '2', content: 'B' },
      { type: 'tool', name: 'inspect', tool_call_id: '1', content: 'A' },
    ] },
    { message: { type: 'ai', content: 'Next', tool_calls: [inspect('C', '1')] }, results: [
      { type: 'tool', name: 'inspect', tool_call_id: '1', content: 'C' },
    ] },
  ]);
});

test('an incomplete batch cannot borrow a later receipt, and no note means no preceding or final call', async () => {
  const { query } = history([
    new AIMessage({ content: 'Partial', tool_calls: [inspect('A', '1'), inspect('B', '2')] }), body('A', '1'),
    new AIMessage({ content: ' ', tool_calls: [inspect('B', '2')] }), body('B', '2'),
    new AIMessage({ content: 'Here', tool_calls: [inspect('C', '2')] }), body('C', '2'),
    new AIMessage({ content: '', tool_calls: [inspect('D', '3')] }), body('D', '3'),
    new AIMessage('Delivered'),
  ]);
  assert.deepEqual(notes(JSON.parse(await query({ kind: 'progress' })).records), [
    { message: { type: 'ai', content: 'Here', tool_calls: [inspect('C', '2')] }, results: [
      { type: 'tool', name: 'inspect', tool_call_id: '2', content: 'C' },
    ] },
  ]);
  assert.deepEqual(JSON.parse(await query({ delegation_id: 'other' })).records, []);
});

test('compact bounds long results and full still omits private reasoning and artifacts', async () => {
  const text = 'start' + 'a'.repeat(600) + 'middle' + 'b'.repeat(600) + 'end';
  const { query, published } = history([
    new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')], additional_kwargs: { reasoning_content: 'secret' } }),
    new ToolMessage({ name: 'inspect', tool_call_id: '1', content: text, artifact: { secret: true } }),
  ]);
  assert.ok(!JSON.stringify(published).includes('secret'));
  const compact = JSON.parse(await query({ kind: 'progress' })).records[0].results[0].content;
  assert.ok(compact.startsWith('start') && compact.endsWith('end') && !compact.includes('middle'));
  const full = JSON.parse(await query({ detail: 'full', delegation_id: 'inspect' }));
  assert.equal(full.records[0].results[0].content, text);
});

test('lookup includes a provider call with invalid arguments and its actual error receipt', async () => {
  const args = '{"file":';
  const { query } = history([
    new AIMessage({ content: 'Checking', tool_calls: [],
      additional_kwargs: { tool_calls: [{ id: 'bad', type: 'function', function: { name: 'inspect', arguments: args } }] },
      invalid_tool_calls: [{ id: 'bad', name: 'inspect', args, type: 'invalid_tool_call', error: 'Invalid JSON' }],
    }),
    new ToolMessage({ tool_call_id: 'bad', status: 'error', content: 'Invalid JSON' }),
  ]);
  assert.deepEqual(notes(JSON.parse(await query({ kind: 'progress' })).records), [
    { message: { type: 'ai', content: 'Checking', tool_calls: [{ name: 'inspect', args, id: 'bad' }] }, results: [
      { type: 'tool', tool_call_id: 'bad', status: 'error', content: 'Invalid JSON' },
    ] },
  ]);
});

test('publication is opt-in and the bound lookup follows edits to the current work queue', async () => {
  const { input, queue, item, query, published } = history([
    new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')] }), body('A', '1'),
  ]);
  const selection = queryAgentMessages(published).main().goals('all').supervisor(scope.runId).select();
  assert.deepEqual(selection.messages, []);
  assert.equal(selection.diagnostics.excluded[0].reason, 'evidence_not_selected');
  for (const other of [{ ...input, threadId: 'other' }, { ...input, catalog: { ...input.catalog, capabilityNames: [] } }]) {
    const { query: lookup } = bindHistory(other, queue);
    assert.deepEqual(JSON.parse(await lookup({})).records.map((r: { kind: string }) => r.kind), ['delivery']);
  }
  queue.apply({ update: [{ id: item.id, objective: 'New task' }] });
  assert.deepEqual(JSON.parse(await query({ kind: 'progress' })).records, []);
  const { records } = JSON.parse(await query({}));
  assert.deepEqual(records.map((r: { kind: string }) => r.kind), ['delivery']);
  assert.equal(records[0].task, 'Review');
  queue.apply({ update: [{ id: item.id, objective: item.objective }] });
  assert.equal(JSON.parse(await query({})).total, 2);
  queue.apply({ remove: [item.id] });
  assert.deepEqual(JSON.parse(await query({})).records, records);
});

test('the same lookup recomputes visible pages after reassignment and keeps matching completed work', async () => {
  const { input, queue, item, query, published } = history([
    new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')] }), body('A', '1'),
  ]);
  const first = async () => JSON.parse(await query({ limit: 1 }));
  const page = await first();
  assert.equal(page.total, 2);
  assert.equal(page.records[0].kind, 'progress');
  assert.equal(page.next_offset, 1);
  queue.apply({ update: [{ id: item.id, capability: 'other' }] });
  const changed = await first();
  assert.equal(changed.total, 1);
  assert.equal(changed.records[0].kind, 'delivery');
  assert.equal(changed.next_offset, undefined);
  assert.deepEqual(historyTools({ ...input, messages: [published[0]] }), {});
  queue.apply({ update: [{ id: item.id, capability: item.capability }] });
  queue.apply({ complete: [item.id] });
  assert.deepEqual(await first(), page);
});

test('a complete batch remains queryable on a normal return with no final text', async () => {
  const { input, published, query, queue, item } = history([
    new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')] }), body('A', '1'),
  ], '');
  assert.deepEqual(published.map(m => m.id), ['native-0', 'native-1']);
  const page = JSON.parse(await query({ work_item_id: item.id, run_id: scope.runId }));
  assert.equal(page.total, 1);
  assert.equal(page.records[0].period, 'previous');
  assert.equal(page.records[0].message_id, 'native-0');
  assert.equal(page.records[0].results[0].content, 'A');
  assert.equal(JSON.parse(await query({ kind: 'delivery' })).total, 0);
  assert.equal(JSON.parse(await query({ message_id: 'native-1' })).total, 0);
  assert.deepEqual(historyTools({ ...input, threadId: 'other' }), {});
  queue.apply({ remove: [item.id] });
  assert.equal(JSON.parse(await query({})).total, 0);
});

test('a native run has no history tool even when it includes both a Note and a report', () => {
  const { input } = history([
    new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')] }), body('A', '1'),
  ]);
  assert.deepEqual(historyTools({ ...input, runId: scope.runId }), {});
  assert.deepEqual(historyTools(input, new Set([input.runId, scope.runId])), {});
});

test('an exact ID cannot bring an adopted run back into a mixed history lookup', async () => {
  const { input, item, queue, published } = history([
    new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')] }), body('A', '1'),
  ]);
  const earlier = createDeliveryResult({
    id: 'earlier-receipt', runId: 'earlier', delegationId: 'earlier-worker', sourceLane: scope.lane,
    workItemId: item.id, task: item.objective, result: 'Earlier report.', createdAt: '2026-01-01T00:00:00Z',
  });
  const messages = [...withDeliveryCalls([earlier]), ...input.messages];
  const { query } = bindHistory({ ...input, messages }, queue, new Set([input.runId, scope.runId]));
  const [recent] = readCapabilityExecutions(input.messages);
  for (const filter of [{ run_id: scope.runId }, { message_id: recent.messageId },
    { message_id: published[0].id }, { delegation_id: scope.delegationId }]) {
    assert.equal(JSON.parse(await query(filter)).total, 0);
  }
  const page = JSON.parse(await query({ work_item_id: item.id }));
  assert.equal(page.total, 1);
  assert.equal(page.records[0].message_id, earlier.id);
  assert.deepEqual(JSON.parse(await query({ message_id: earlier.id })), page);
});

test('a textless return supersedes prior evidence for period classification, a rejected dispatch does not', () => {
  const { input, item } = history([
    new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')] }), body('A', '1'),
  ]);
  const callId = 'retry';
  const metadata = { runId: scope.runId };
  const request = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [
    { name: 'delegate_capability', id: callId, args: { item: item.id } },
  ] }), { ...metadata, source: 'supervisor' });
  const rejected = createRejectedCapabilityExecutionMessage({
    callId, metadata, workItemId: item.id, content: 'Unavailable',
  });
  const missing = createCapabilityExecutionMessage({
    callId, metadata,
    execution: { workItemId: item.id, delegationId: 'retry-attempt', capability: item.capability,
      task: item.objective, briefing: '' },
    result: { status: 'returned', delivery: null },
  });
  function periods(receipt: ToolMessage, runId = scope.runId) {
    const messages = [...input.messages, request, receipt];
    // The underlying reader can also classify a complete, unfiltered ledger.
    const reader = createEvidenceReader({ runId, messages, threadId: input.threadId,
      capabilityNames: input.catalog.capabilityNames, executions: readCapabilityExecutions(messages) })!;
    if (receipt === missing) {
      const { message_id } = JSON.parse(receipt.text);
      assert.ok(message_id);
      assert.equal(reader.query({ message_id }).total, 0);
    }
    const { records } = reader.query({ work_item_id: item.id }, () => item);
    return records.map((r: { period: string }) => r.period);
  }
  assert.deepEqual(periods(rejected), ['current', 'current']);
  assert.deepEqual(periods(missing), ['previous', 'previous']);
  assert.deepEqual(periods(rejected, 'next-run'), ['previous', 'previous']);
});

test('exclude other delegations, synthetic notices and mismatched receipts', () => {
  const call = () => new AIMessage({ content: 'Checking', tool_calls: [inspect('A', '1')] });
  const rows = [setAgentMessageMetadata(call(), { synthetic: true }), body('A', '1'),
    call(), setAgentMessageMetadata(body('A', '1'), { runtimeNotice: 'subagent_budget' }),
    call(), new ToolMessage({ name: 'other', content: 'Wrong', tool_call_id: '1' }),
  ].map(m => setAgentMessageMetadata(m, scope));
  rows.push(...[call(), body('A', '1')].map(m => setAgentMessageMetadata(m, { ...scope, delegationId: 'old' })));
  assert.deepEqual(collectWorkerEvidence(rows, scope), []);
});


test('long native reports and tool batches stay intact even when the shared budget is exceeded', async () => {
  const long = 'large entry '.repeat(4000);
  const { published, query } = history([
    new AIMessage({ content: 'Check two files', tool_calls: [inspect(long, 'a'), inspect('b', 'b')] }),
    body(long, 'a'), body('two', 'b'),
  ], long);
  const input = [...published];
  const request = { systemMessage: new SystemMessage('Review'), tools: [] };
  fitHistoryResults(input, request, 4096);
  assert.deepEqual(input, published);
  assert.deepEqual(input.map(m => m.text), ['Check two files', long, 'two', long]);
  assert.ok(AIMessage.isInstance(input[0]));
  assert.equal(input[0].tool_calls?.[0].args.file, long);
  const { records } = JSON.parse(await query({ kind: 'progress', detail: 'full' }));
  assert.equal(records[0].message.tool_calls[0].args.file, long);
  assert.equal(records[0].results.length, 2);
});

test('a raw-only Worker call and its error stay together when a history lookup will not fit', () => {
  const note = new AIMessage('Check');
  note.additional_kwargs.tool_calls = [{ id: 'invalid', type: 'function',
    function: { name: 'inspect', arguments: '{' + 'x'.repeat(48000) } }];
  const { published } = history([note, new ToolMessage({
    name: 'inspect', tool_call_id: 'invalid', content: 'Invalid JSON', status: 'error',
  })]);
  const lookup = new ToolMessage({ name: 'query_agent_messages', tool_call_id: 'history', content: 'x'.repeat(3000) });
  const messages = [...published, lookup];
  fitHistoryResults(messages, { systemMessage: new SystemMessage('Review'), tools: [] }, 4096);
  assert.equal(published.length, 3);
  assert.deepEqual(messages.slice(0, -1), published);
  const last = messages.at(-1);
  assert.ok(ToolMessage.isInstance(last) && last.status === 'error');
  assert.equal(last.tool_call_id, 'history');
});

test('an unrenderable lookup does not also evict native Worker evidence', () => {
  const { published, tool } = history([]);
  const messages = [...published, new ToolMessage({ id: 'lookup', name: tool.name,
    tool_call_id: 'query', content: 'x'.repeat(48000) })];
  fitHistoryResults(messages, { systemMessage: new SystemMessage('Review'), tools: [] }, 4096);
  assert.equal(messages[0], published[0]);
  assert.equal(messages[1].id, 'lookup');
  assert.ok(ToolMessage.isInstance(messages[1]) && messages[1].status === 'error');
});
