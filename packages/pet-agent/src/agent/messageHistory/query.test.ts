import assert from 'node:assert/strict';
import test from 'node:test';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata, queryAgentMessages, setAgentMessageMetadata } from '../messages';
import { createWorkQueue } from '../workQueue/queue';
import { collectWorkerEvidence, createMessageHistory, evidenceMessages, historyQuerySchema } from './index';

const owner = 'owner';
const selection = { owner, runId: 'next', capabilityNames: ['verify'] };

function example(n: number, steps: string[] = [], text = 'Delivered') {
  const scope = { runId: 'run-' + n, delegationId: 'batch-' + n, lane: 'capability:verify' as const };
  const input = { workItemId: 'work-1', task: 'Check', briefing: '', capability: 'verify', delegationId: scope.delegationId };
  const delivery = { id: 'delivery-' + n, scope, task: input.task, text };
  // The provider can reuse the same call ID in a later tool round.
  const rows = [...steps.flatMap(step => [
    new AIMessage({ content: step, tool_calls: [{ name: 'inspect', args: {}, id: 'same' }] }),
    new ToolMessage({ name: 'inspect', tool_call_id: 'same', content: 'result for ' + step }),
  ]), new AIMessage(text)].map(row => setAgentMessageMetadata(row, { ...scope, owner }));
  const result = { status: 'returned' as const, delivery, deliverables: [{ uri: 'artifact://demo/result' }],
    evidence: collectWorkerEvidence(rows, scope, owner) };
  return { messages: evidenceMessages(input, owner, result), input, rows, result };
}

test('notes are independently addressable without severing their receipts or publishing them on main', () => {
  const queue = createWorkQueue('work');
  queue.apply({ add: [{ capability: 'verify', objective: 'Check' }] });
  const { messages, result } = example(1, ['inspect', 'change', 'verify']);
  assert.equal(messages.length, 4);
  assert.equal(new Set(messages.map(m => m.id)).size, 4);
  assert.deepEqual(queryAgentMessages(messages).main().select().messages, []);
  const history = createMessageHistory({ ...selection, messages }, queue)!;
  const notes = history.query({ kind: 'progress', delegation_id: 'batch-1', work_item_id: 'work-1' });
  assert.equal(notes.total, 3);
  assert.deepEqual(notes.records.map(r => r.kind === 'progress' && r.message.content), ['inspect', 'change', 'verify']);
  const id = notes.records[2].message_id!;
  const one = history.query({ message_id: id, detail: 'full' });
  assert.equal(one.total, 1);
  const [record] = one.records;
  assert.ok(record.kind === 'progress');
  assert.deepEqual(record.results.map(r => r.content), ['result for verify']);
  assert.equal(history.query({ message_id: id, run_id: 'something-else' }).total, 0);
  assert.equal(history.query({ message_id: id, capability: 'other' }).total, 0);
  const [delivery] = history.query({ kind: 'delivery' }).records;
  assert.ok(delivery.kind === 'delivery');
  assert.deepEqual(delivery.delivery, result.delivery);
  assert.deepEqual(delivery.deliverables, result.deliverables);
  assert.equal(delivery.message_id, result.delivery.id);

  queue.apply({ remove: ['work-1'] });
  assert.equal(history.query({ message_id: id }).total, 0);
  assert.equal(history.query({}).total, 1);
});

test('a delivery with no notes can be discovered, paged and read in full after its item is gone', () => {
  const queue = createWorkQueue('fresh');
  const text = 'a'.repeat(600) + 'recover this identifier' + 'b'.repeat(600);
  const { messages } = example(0, [], text);
  for (let n = 1; n <= 8; n++) messages.push(...example(n).messages);
  const history = createMessageHistory({ ...selection, messages }, queue)!;
  const head = history.query({ capability: 'verify' });
  assert.equal(head.total, 9);
  assert.equal(head.records.length, 8);
  assert.equal(head.records[0].message_id, 'delivery-8');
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
  assert.equal(createMessageHistory({ ...selection, messages, owner: 'different' }, queue), undefined);
  assert.equal(createMessageHistory({ ...selection, messages, capabilityNames: [] }, queue), undefined);
  for (const invalid of [{ offset: -1 }, { limit: 0 }, { limit: 33 }, { kind: 'private' }]) {
    assert.equal(historyQuerySchema.safeParse(invalid).success, false);
  }
});

test('a batch of deliveries shares a text budget and resumes at the first unread record', () => {
  const text = '🪐'.repeat(8_192);
  const messages = [1, 2, 3].flatMap(i => example(i, [], text).messages);
  const history = createMessageHistory({ ...selection, messages }, createWorkQueue('fresh'))!;
  const first = history.query({ detail: 'full' });
  assert.equal(first.total, 3);
  assert.deepEqual(first.records.map(r => r.message_id), ['delivery-3', 'delivery-2']);
  assert.equal(first.next_offset, 2);
  const next = history.query({ detail: 'full', offset: first.next_offset });
  assert.deepEqual(next.records.map(r => r.message_id), ['delivery-1']);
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
  const { messages, result } = example(1, [], text);
  messages.unshift(...example(0).messages);
  const history = createMessageHistory({ ...selection, messages }, createWorkQueue('fresh'))!;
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
    assert.equal(record.message_id, result.delivery.id);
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

test('text_offset selects one authorized delivery only and normal full reads stay unpaged', () => {
  const queue = createWorkQueue('work');
  queue.apply({ add: [{ capability: 'verify', objective: 'Check' }] });
  const text = '🌍'.repeat(16_384);
  const { messages } = example(1, ['first'], text);
  const [foreign] = example(2).messages;
  setAgentMessageMetadata(foreign, { owner: 'other' });
  const history = createMessageHistory({ ...selection, messages: [...messages, foreign] }, queue)!;
  const [normal] = history.query({ kind: 'delivery', detail: 'full' }).records;
  assert.ok(normal.kind === 'delivery');
  assert.equal(normal.delivery.text, text);
  assert.ok(!('text_offset' in normal));
  const at = { message_id: normal.message_id, text_offset: 16_382 };
  const [tail] = history.query(at).records;
  assert.ok(tail.kind === 'delivery');
  assert.equal(tail.delivery.text, '🌍🌍');
  for (const filter of [{ ...at, message_id: foreign.id }, { ...at, message_id: messages[0].id },
    { ...at, capability: 'other' }, { ...at, work_item_id: 'other' }, { ...at, run_id: 'other' }]) {
    const page = history.query(filter);
    assert.equal(page.total, 0);
    assert.deepEqual(page.records, []);
  }
});

test('text_offset accepts only non-negative safe integer positions for a single delivery', () => {
  const target = { message_id: 'delivery-0', text_offset: 0 };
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
  const { messages, result } = example(1, [], text);
  const history = createMessageHistory({ ...selection, messages }, createWorkQueue('fresh'))!;
  const target = { message_id: result.delivery.id, text_search: term };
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

test('an unsuccessful text_search reveals no hidden deliveries or progress', () => {
  const queue = createWorkQueue('work');
  queue.apply({ add: [{ capability: 'verify', objective: 'Check' }] });
  const { messages } = example(1, ['Fact'], 'Fact');
  const [foreign] = example(2, [], 'Fact').messages;
  setAgentMessageMetadata(foreign, { owner: 'other' });
  const history = createMessageHistory({ ...selection, messages: [...messages, foreign] }, queue)!;
  const target = { message_id: 'delivery-1', text_search: 'Fact' };
  assert.equal(history.query(target).total, 1);
  const miss = history.query({ ...target, message_id: 'unknown' });
  assert.deepEqual(miss.records, []);
  assert.equal(miss.total, 0);
  for (const query of [{ ...target, message_id: foreign.id }, { ...target, message_id: messages[0].id },
    { ...target, capability: 'other' }, { ...target, text_offset: 1 }, { ...target, text_search: 'fact' },
    { ...target, text_search: 'F.*t' }, { ...target, text_search: 'artifact://demo/result' }]) {
    assert.deepEqual(history.query(query), miss);
  }
});

test('text_search requires a short nonblank literal and one delivery ID', () => {
  const input = { message_id: 'delivery-1', text_search: ' [x] ' };
  assert.deepEqual(historyQuerySchema.parse(input), input);
  for (const query of [{ text_search: 'x' }, { ...input, kind: 'progress' },
    ...['', '  ', 'x'.repeat(257), 1].map(text_search => ({ ...input, text_search }))]) {
    assert.equal(historyQuerySchema.safeParse(query).success, false);
  }
});

test('mixed approval owners cannot publish a delivery copy, even if the final owner matches again', () => {
  const { rows, input, result } = example(0, ['first', 'second']);
  setAgentMessageMetadata(rows[3], { owner: undefined });
  const evidence = collectWorkerEvidence(rows, result.delivery.scope, owner);
  const published = evidenceMessages(input, owner, { ...result, evidence });
  assert.deepEqual(published.map(m => getAgentMessageMetadata(m).evidenceKind), ['progress']);
  assert.equal(JSON.parse(published[0].text).message.content, 'first');
  assert.deepEqual(evidenceMessages(input, owner, { ...result, delivery: null, status: 'missing_deliverable' }), []);
});

test('publication and lookup reject mismatched scopes without reading unrelated pages', () => {
  const queue = createWorkQueue('work');
  const { input, result, messages } = example(0);
  assert.throws(() => evidenceMessages({ ...input, delegationId: 'other' }, owner, result));
  setAgentMessageMetadata(messages[0], { delegationId: 'other' });
  messages.push(...example(1).messages);
  const history = createMessageHistory({ ...selection, messages }, queue)!;
  assert.equal(history.query({ limit: 1 }).records[0].message_id, 'delivery-1');
  assert.throws(() => history.query({ message_id: 'delivery-0' }));
  assert.deepEqual(history.query({ delegation_id: 'batch-0' }).records, []);
});
