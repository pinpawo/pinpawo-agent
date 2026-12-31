import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { createCapabilityExecutionMessage, readCapabilityExecutions } from '../../orchestrator/executionMessages';
import { markSubagentGuardStop } from '../../../subagent/guardStop';
import { getAgentMessageLane, setAgentMessageMetadata } from '../metadata';
import { queryAgentMessages } from '../query';
import { collectWorkerEvidence, createEvidenceReader, evidenceMessages, historyQuerySchema, readPublishedNotes } from './index';

const threadId = 'thread';
const selection = { threadId, runId: 'next', capabilityNames: ['verify'] };
const visibleWork = (id: string) => id === 'work-1' ? { capability: 'verify' } : undefined;

function lookup(messages: BaseMessage[]) {
  return createEvidenceReader({ ...selection, messages, executions: readCapabilityExecutions(messages) })!;
}

function example(n: number, steps: string[] = [], text = 'Delivered') {
  const scope = { runId: 'run-' + n, delegationId: 'batch-' + n, lane: 'capability:verify' as const };
  const input = { briefing: '', workItemId: 'work-1', task: 'Check', capability: 'verify', delegationId: scope.delegationId };
  const delivery = { scope, task: input.task, text };
  // The provider can reuse the same call ID in a later tool round.
  const rows = [...steps.flatMap(step => [
    new AIMessage({ content: step, tool_calls: [{ name: 'inspect', args: {}, id: 'same' }] }),
    new ToolMessage({ name: 'inspect', tool_call_id: 'same', content: 'result for ' + step }),
  ]), new AIMessage(text)].map((row, index) => {
    row.id = 'worker-' + n + '-' + index;
    return setAgentMessageMetadata(row, scope);
  });
  const result = { status: 'returned' as const, delivery, deliverables: [{ uri: 'artifact://demo/result' }],
    evidence: collectWorkerEvidence(rows, scope) };
  const metadata = { runId: scope.runId, source: 'supervisor' };
  const callId = 'delegate-' + n;
  const request = setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [
    { id: callId, name: 'delegate_capability', args: { item: input.workItemId } },
  ] }), metadata);
  const receipt = createCapabilityExecutionMessage({ callId, metadata, execution: input, messageId: 'receipt-' + n,
    result: { status: result.status, delivery, deliverables: result.deliverables } });
  const notes = evidenceMessages(input, threadId, result);
  return { messages: [request, receipt, ...notes], input, rows, result, notes, receipt };
}

test('notes are independently addressable without severing their receipts or publishing them on main', () => {
  const { messages, result, receipt, rows, notes: published } = example(1, ['inspect', 'change', 'verify']);
  assert.deepEqual(published.map(m => [m.id, m.type, m.text]), rows.map(m => [m.id, m.type, m.text]));
  assert.ok(published.every(m => getAgentMessageLane(m) === 'evidence'));
  assert.ok(rows.every(m => getAgentMessageLane(m) === 'capability:verify'));
  assert.equal(readPublishedNotes(messages).length, 3);
  assert.deepEqual(queryAgentMessages(messages).main().select().messages, messages.slice(0, 2));
  const history = lookup(messages);
  const notes = history.query({ kind: 'progress', delegation_id: 'batch-1', work_item_id: 'work-1' }, visibleWork);
  assert.equal(notes.total, 3);
  assert.deepEqual(notes.records.map(r => r.kind === 'progress' && r.message.content), ['inspect', 'change', 'verify']);
  const id = notes.records[2].message_id!;
  assert.equal(id, rows[4].id);
  const one = history.query({ message_id: id, detail: 'full' }, visibleWork);
  assert.equal(one.total, 1);
  const [record] = one.records;
  assert.ok(record.kind === 'progress');
  assert.deepEqual(record.results.map(r => r.content), ['result for verify']);
  assert.equal(history.query({ message_id: id, run_id: 'something-else' }, visibleWork).total, 0);
  assert.equal(history.query({ message_id: id, capability: 'other' }, visibleWork).total, 0);
  const [delivery] = history.query({ kind: 'delivery' }).records;
  assert.ok(delivery.kind === 'delivery');
  assert.deepEqual(delivery.delivery, result.delivery);
  assert.deepEqual(delivery.deliverables, result.deliverables);
  assert.equal(delivery.message_id, receipt.id);
  const { message_id } = JSON.parse(receipt.text);
  assert.deepEqual(history.query({ message_id }).records, [delivery]);
  assert.equal(history.query({ message_id: receipt.tool_call_id }).total, 0);

  // With no matching work, the same index still returns the delivery.
  assert.equal(history.query({ message_id: id }).total, 0);
  assert.equal(history.query({}).total, 1);
});

test('a delivery with no notes can be discovered, paged and read in full after its item is gone', () => {
  const text = 'a'.repeat(600) + 'recover this identifier' + 'b'.repeat(600);
  const { messages } = example(0, [], text);
  for (let n = 1; n <= 8; n++) messages.push(...example(n).messages);
  const history = lookup(messages);
  const head = history.query({ capability: 'verify' });
  assert.equal(head.total, 9);
  assert.equal(head.records.length, 8);
  assert.equal(head.records[0].message_id, 'receipt-8');
  assert.equal(head.next_offset, 8);
  const tail = history.query({ capability: 'verify', offset: head.next_offset });
  assert.equal(tail.next_offset, undefined);
  const [preview] = tail.records;
  assert.ok(preview.kind === 'delivery');
  assert.ok(!preview.delivery.text.includes('recover this identifier'));
  const [record] = history.query({ message_id: preview.message_id, detail: 'full' }).records;
  assert.ok(record.kind === 'delivery');
  assert.equal(record.delivery.text, text);
  assert.equal(record.period, 'previous');
  assert.equal(history.query({ kind: 'progress' }).total, 0);
  const unrestricted = createEvidenceReader({ ...selection, messages, executions: readCapabilityExecutions(messages),
    threadId: 'different', capabilityNames: [] })!;
  assert.deepEqual(unrestricted.query({}), head);
  assert.equal(createEvidenceReader({ ...selection, messages: [], executions: [] }), undefined);
  for (const invalid of [{ offset: -1 }, { limit: 0 }, { limit: 33 }, { kind: 'private' }]) {
    assert.equal(historyQuerySchema.safeParse(invalid).success, false);
  }
});

test('a batch of deliveries shares a text budget and resumes at the first unread record', () => {
  const text = '🪐'.repeat(8_192);
  const messages = [1, 2, 3].flatMap(i => example(i, [], text).messages);
  const history = lookup(messages);
  const first = history.query({ detail: 'full' });
  assert.equal(first.total, 3);
  assert.deepEqual(first.records.map(r => r.message_id), ['receipt-3', 'receipt-2']);
  assert.equal(first.next_offset, 2);
  const next = history.query({ detail: 'full', offset: first.next_offset });
  assert.deepEqual(next.records.map(r => r.message_id), ['receipt-1']);
  assert.equal(next.next_offset, undefined);
  for (const record of [...first.records, ...next.records]) {
    assert.ok(record.kind === 'delivery');
    assert.equal(record.delivery.text, text);
  }
  const previews = history.query({});
  assert.equal(previews.records.length, 3);
  for (const record of previews.records) {
    assert.ok(record.kind === 'delivery');
    assert.ok(record.delivery.text.length <= 1024);
    assert.equal(Buffer.from(record.delivery.text).toString(), record.delivery.text);
  }
});

test('text pages reconstruct one delivery exactly and never advance the record cursor', () => {
  const text = ('a'.repeat(4095) + '🪐').repeat(4) + '最后一行';
  const chars = Array.from(text);
  const { messages, result, receipt } = example(1, [], text);
  messages.unshift(...example(0).messages);
  const history = lookup(messages);
  const compact = history.query({ limit: 1 });
  const [preview] = compact.records;
  assert.ok(preview.kind === 'delivery');
  assert.ok(preview.delivery.text.includes('[…truncated…]'));
  assert.ok(!('text_offset' in preview));
  const first = history.query({ detail: 'full', limit: 1 });
  assert.equal(first.total, 2);
  assert.equal(first.next_offset, 1);
  const { message_id } = first.records[0];
  let restored = '';
  for (let offset = 0; offset < chars.length; offset += 4096) {
    const [record] = offset === 0 ? first.records : history.query({ message_id, text_offset: offset }).records;
    assert.ok(record.kind === 'delivery' && 'text_offset' in record);
    assert.equal(record.message_id, receipt.id);
    assert.deepEqual(record.deliverables, result.deliverables);
    assert.equal(record.text_offset, offset);
    assert.equal(record.text_length, chars.length);
    assert.equal(record.next_text_offset, offset + 4096 < chars.length ? offset + 4096 : undefined);
    assert.equal(record.delivery.text, chars.slice(offset, offset + 4096).join(''));
    restored += record.delivery.text;
  }
  assert.equal(restored, text);
  assert.deepEqual(history.query({ limit: 1 }), compact);
  for (const offset of [chars.length, chars.length + 1]) {
    const [end] = history.query({ message_id, text_offset: offset }).records;
    assert.ok(end.kind === 'delivery' && 'text_offset' in end);
    assert.equal(end.delivery.text, '');
    assert.equal(end.text_length, chars.length);
    assert.equal(end.next_text_offset, undefined);
  }
});

test('text_offset selects one main delivery only and normal full reads stay unpaged', () => {
  const text = '🌍'.repeat(16_384);
  const { messages } = example(1, ['first'], text);
  const [foreign] = example(2, ['Other']).notes;
  setAgentMessageMetadata(foreign, { threadId: 'other' });
  const history = lookup([...messages, foreign]);
  const [normal] = history.query({ kind: 'delivery', detail: 'full' }).records;
  assert.ok(normal.kind === 'delivery');
  assert.equal(normal.delivery.text, text);
  assert.ok(!('text_offset' in normal));
  const at = { message_id: normal.message_id, text_offset: 16_382 };
  const [tail] = history.query(at, visibleWork).records;
  assert.ok(tail.kind === 'delivery');
  assert.equal(tail.delivery.text, '🌍🌍');
  for (const filter of [{ ...at, message_id: foreign.id }, { ...at, message_id: messages[2].id },
    { ...at, capability: 'other' }, { ...at, work_item_id: 'other' }, { ...at, run_id: 'other' }]) {
    const page = history.query(filter, visibleWork);
    assert.equal(page.total, 0);
    assert.deepEqual(page.records, []);
  }
});

test('text_offset accepts only non-negative safe integer positions for a single delivery', () => {
  const target = { message_id: 'receipt-0', text_offset: 0 };
  assert.ok(historyQuerySchema.safeParse(target).success);
  for (const invalid of [{ text_offset: 0 }, { ...target, kind: 'progress' }, { ...target, message_id: ' ' },
    ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1'].map(text_offset => ({ ...target, text_offset }))]) {
    assert.equal(historyQuerySchema.safeParse(invalid).success, false);
  }
});

test('text_search finds the first literal match after a Unicode offset and resumes at the actual page end', () => {
  const term = '🔎 Fee [A.+]';
  const text = '🌍'.repeat(10_000) + term + 'one' + '🛟'.repeat(8000) + term + 'two';
  const chars = Array.from(text);
  const { messages, receipt } = example(1, [], text);
  const history = lookup(messages);
  const target = { message_id: receipt.id, text_search: term };
  const first = history.query(target);
  assert.equal(first.total, 1);
  assert.equal(first.records.length, 1);
  const [page] = first.records;
  assert.ok(page.kind === 'delivery' && 'text_offset' in page);
  assert.equal(page.text_offset, 10_000 - 256);
  assert.equal(page.text_length, chars.length);
  assert.equal(page.next_text_offset, page.text_offset + 4096);
  assert.equal(page.delivery.text, chars.slice(page.text_offset, page.next_text_offset).join(''));
  assert.ok(page.delivery.text.includes(term + 'one'));
  const [next] = history.query({ message_id: target.message_id, text_offset: page.next_text_offset }).records;
  assert.ok(next.kind === 'delivery' && 'text_offset' in next);
  assert.equal(page.delivery.text + next.delivery.text, chars.slice(page.text_offset, next.next_text_offset).join(''));
  const [second] = history.query({ ...target, text_offset: page.next_text_offset }).records;
  assert.ok(second.kind === 'delivery' && 'text_offset' in second);
  assert.equal(second.next_text_offset, undefined);
  assert.equal(second.delivery.text, '🛟'.repeat(256) + term + 'two');
  const [exact] = history.query({ ...target, text_offset: 10_000 }).records;
  assert.ok(exact.kind === 'delivery' && exact.delivery.text.startsWith(term));
});

test('text_search matches only the requested main delivery', () => {
  const { messages } = example(1, ['Fact'], 'Fact');
  const [foreign] = example(2, ['Other']).notes;
  setAgentMessageMetadata(foreign, { threadId: 'other' });
  const history = lookup([...messages, foreign]);
  const target = { message_id: 'receipt-1', text_search: 'Fact' };
  assert.equal(history.query(target, visibleWork).total, 1);
  const miss = history.query({ ...target, message_id: 'unknown' });
  assert.deepEqual(miss.records, []);
  assert.equal(miss.total, 0);
  for (const query of [{ ...target, message_id: foreign.id }, { ...target, message_id: messages[2].id },
    { ...target, capability: 'other' }, { ...target, text_offset: 1 }, { ...target, text_search: 'fact' },
    { ...target, text_search: 'F.*t' }, { ...target, text_search: 'artifact://demo/result' }]) {
    assert.deepEqual(history.query(query, visibleWork), miss);
  }
});

test('text_search requires a short nonblank literal and one receipt message ID', () => {
  const input = { message_id: 'receipt-1', text_search: ' [x] ' };
  assert.deepEqual(historyQuerySchema.parse(input), input);
  for (const query of [{ text_search: 'x' }, { ...input, kind: 'progress' },
    ...['', '  ', 'x'.repeat(257), 1].map(text_search => ({ ...input, text_search }))]) {
    assert.equal(historyQuerySchema.safeParse(query).success, false);
  }
});

test('neither a note nor its receipt can cross thread, run or item boundaries', () => {
  const { messages, notes, receipt } = example(0, ['first', 'second']);
  const executions = readCapabilityExecutions(messages);
  const reader = (id: string) => createEvidenceReader({ ...selection, messages, executions, threadId: id })!;
  assert.deepEqual(reader('other').query({}, visibleWork).records.map(r => r.kind), ['delivery']);
  setAgentMessageMetadata(notes[0], { workItemId: 'different' });
  assert.deepEqual(reader(threadId).query({}, visibleWork).records.map(r => r.message_id), [notes[2].id, receipt.id]);
  setAgentMessageMetadata(notes[3], { runId: 'different' });
  assert.deepEqual(reader(threadId).query({}, visibleWork).records.map(r => r.message_id), [receipt.id]);
});

test('a note batch must still match the task recorded at delegation', () => {
  const { messages, notes } = example(0, ['first']);
  for (const message of notes.slice(0, 2)) setAgentMessageMetadata(message, { task: 'different' });
  assert.equal(readPublishedNotes(messages).length, 1);
  assert.equal(lookup(messages).query({ kind: 'progress' }, visibleWork).total, 0);
});

test('publication requires the original message IDs and matching delegation', () => {
  const { input, result } = example(0, ['first']);
  assert.throws(() => evidenceMessages({ ...input, delegationId: 'other' }, threadId, result));
  assert.throws(() => evidenceMessages({ ...input, task: 'different' }, threadId, result));
  setAgentMessageMetadata(result.evidence[1], { runId: 'other' });
  assert.throws(() => evidenceMessages(input, threadId, { ...result, delivery: null }));
  setAgentMessageMetadata(result.evidence[1], result.delivery.scope);
  result.evidence[1].id = undefined;
  assert.throws(() => evidenceMessages(input, threadId, result), /Missing message identity/);
});

test('an invalid tail cannot turn an earlier message into a final report or suppress complete notes', () => {
  const { input, rows, result } = example(1, ['first'], 'intermediate');
  const { scope } = result.delivery;
  for (const tail of [
    new AIMessage(' '),
    new AIMessage({ content: 'calling', tool_calls: [{ name: 'inspect', id: 'pending', args: {} }] }),
    markSubagentGuardStop(new AIMessage('stopped'), 'subagent_context_limit_reached'),
    new ToolMessage({ name: 'inspect', content: 'not a report', tool_call_id: 'orphan' }),
  ]) {
    const evidence = collectWorkerEvidence([...rows, setAgentMessageMetadata(tail, scope)], scope);
    const published = evidenceMessages(input, threadId, { ...result, delivery: null, evidence });
    assert.deepEqual(published.map(m => m.id), [rows[0].id, rows[1].id]);
  }
});

test('a private final message only publishes its public text, keeping its native address', () => {
  const { input, result } = example(0);
  const tail = setAgentMessageMetadata(new AIMessage({
    id: 'native-final', content: [{ type: 'text', text: 'Delivered' }],
    additional_kwargs: { reasoning_content: 'secret' }, response_metadata: { internal: 'secret' },
    usage_metadata: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
  }), result.delivery.scope);
  const evidence = collectWorkerEvidence([tail], result.delivery.scope);
  const [published] = evidenceMessages(input, threadId, { ...result, evidence });
  assert.ok(AIMessage.isInstance(published));
  assert.equal(published.id, tail.id);
  assert.equal(published.text, 'Delivered');
  assert.equal(published.usage_metadata, undefined);
  assert.doesNotMatch(JSON.stringify(published), /secret/);
  assert.equal(readPublishedNotes([published]).length, 0);
  assert.equal(getAgentMessageLane(tail), result.delivery.scope.lane);
});
