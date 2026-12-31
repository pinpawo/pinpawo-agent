// Offline only. First materialize anonymous cards. Join judgments to their
// exact cards after review. Neither query counts nor specific calls gate a pass.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { EvidenceRecord, ProgressRecord } from '../../../../packages/pet-agent/src/agent/messages/evidence';
import { preview } from '../../../../packages/pet-agent/src/agent/messages/evidence/preview';
import { events } from '../worker-compaction/worker-crossing';
import { deliveryCards, type readWorkerExecutions } from './delivery';
import { suites } from './suite';

type Event = ReturnType<typeof events>[number];
type WorkerBatch = Pick<ProgressRecord, 'message' | 'results'>;
type Publication = ProgressRecord & { message_id: string };
type Lookup = EvidenceRecord & { message_id: string; text_offset?: number; text_length?: number; next_text_offset?: number };
const count = z.number().int().nonnegative();
const labelSchema = z.object({
  correct: z.boolean(), resolved: z.boolean(), findings: count, unsupported: count,
  redundantQueries: count, redundantDelegations: count,
}).strict();
const tasks = suites.all;
const [, , tag, judgments, deliveryJudgments] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
const dir = join('.eval-results', 'progress-' + tag);
const labels: Record<string, unknown> = judgments ? JSON.parse(readFileSync(judgments, 'utf8')) : {};
const deliveryLabels = deliveryJudgments
  ? z.record(z.string(), z.boolean()).parse(JSON.parse(readFileSync(deliveryJudgments, 'utf8'))) : undefined;

// The next input on the same branch contains the ordered results of the
// current calls, even with sibling branches executing concurrently.
function sameBatch(starts: Event[], start: Event, id: string, reply: NonNullable<Event['responses']>[number]): WorkerBatch | undefined {
  const next = starts.find(e => e.seq > start.seq && e.role === 'worker'
    && e.messages?.some(m => m.source === 'delegation_briefing' && m.delegationId === id));
  if (!next) return; // Interrupted before the Worker saw a result.
  const calls = reply.tool_calls!;
  const rows = next.messages?.filter(m => m.delegationId === id).slice(-calls.length - 1);
  assert.ok(rows && rows[0].type === 'ai' && rows[0].content === reply.content);
  assert.deepEqual(rows[0].tool_calls, calls);
  const tool_calls = calls.map(({ name, args, id }) => {
    assert.ok(id);
    return { name, args, id };
  });
  const results = rows.slice(1).map(({ type, name, content, status, tool_call_id }) => {
    assert.ok(type === 'tool' && tool_call_id);
    return { type: 'tool' as const, tool_call_id, content, name, status };
  });
  assert.deepEqual(results.map(r => r.tool_call_id).sort(), tool_calls.map(c => c.id).sort());
  // Match JSON publication, which omits absent name/status fields.
  return JSON.parse(JSON.stringify({ message: { type: 'ai', content: reply.content, tool_calls }, results }));
}

// Compare the complete response with the persisted record. A compact query
// can omit the middle of a long result, but must keep its association.
function projection(note: WorkerBatch, full: boolean): WorkerBatch {
  if (full) return note;
  return { message: note.message, results: note.results.map(r => ({ ...r, content: preview(r.content) })) };
}

// The Supervisor can shorten individual messages to fit the input budget.
function assertVisibleText(actual: string, original: string) {
  if (actual !== original) assert.equal(actual, preview(original));
}

function deliveryText(original: string, record: Lookup, args: Record<string, unknown>) {
  const offset = record.text_offset;
  if (offset === undefined) {
    assert.equal(args.text_offset, undefined);
    assert.equal(args.text_search, undefined);
    return args.detail === 'full' ? original : preview(original);
  }
  assert.ok(args.detail === 'full' || args.text_offset !== undefined || args.text_search !== undefined);
  const chars = Array.from(original);
  const from = Number(args.text_offset ?? 0);
  if (typeof args.text_search === 'string') {
    const remaining = chars.slice(from).join('');
    const hit = remaining.indexOf(args.text_search);
    assert.notEqual(hit, -1);
    assert.equal(offset, from + Math.max(0, Array.from(remaining.slice(0, hit)).length - 256));
  } else assert.equal(offset, from);
  assert.equal(record.text_length, chars.length);
  assert.equal(record.next_text_offset, offset + 4096 < chars.length ? offset + 4096 : undefined);
  return chars.slice(offset, offset + 4096).join('');
}

function review(file: string) {
  const { spec, result, trace, ms } = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const task = tasks.find(t => t.id === spec.task)!;
  assert.ok(task && spec.key + '.json' === file);
  const log: Event[] = events(dir, trace);
  const ends = new Map(log.filter(e => e.event === 'model.end').map(e => [e.id, e]));
  const starts = log.filter(e => e.event === 'model.start');
  const executions: ReturnType<typeof readWorkerExecutions> = result.executions;
  const branches = new Map(executions.map(({ delegationId }, i) => [delegationId, i]));
  assert.equal(branches.size, executions.length);
  // A proposed delegation can be rejected before execution. Do not
  // present that proposal to reviewers as an actual follow-up.
  const refused = new Set(starts.flatMap(e => e.messages?.flatMap(m =>
    m.name === 'delegate_capability' && m.type === 'tool' && !m.delegationId &&
    m.status === 'error' && m.tool_call_id ? [m.tool_call_id] : []) ?? []));
  const evidence: string[] = [];
  const timeline: object[] = [];
  const seen = new Set<string>();
  const direct = new Set<string>();
  const directDeliveries = new Set<string>();
  const visible = new Map<string, WorkerBatch>();
  const shownDeliveries = new Set<string>();
  const expected = new Map<string, WorkerBatch[]>();
  const published = new Map<string, WorkerBatch[]>();
  const deliveriesByMessage = new Map(executions.flatMap(({ messageId, delivery, deliverables }) =>
    delivery ? [[messageId, { delivery, deliverables }] as const] : []));
  assert.ok(executions.every(e => e.messageId));
  assert.equal(deliveriesByMessage.size, executions.filter(e => e.delivery).length);
  const byId = new Map<string, Publication>();
  for (const row of result.published as Publication[]) {
    assert.equal(row.kind, 'progress');
    assert.ok(row.message_id && !byId.has(row.message_id));
    byId.set(row.message_id, row);
    const id = row.scope.delegationId;
    published.set(id, [...(published.get(id) ?? []), { message: row.message, results: row.results }]);
  }
  let input = 0, total = 0, missing = 0, turns = 0, opening = 0, notes = 0, queries = 0, full = 0;
  for (const start of starts) {
    // Keep a started Worker in the denominator even if a timeout prevented
    // the native receipt from being written. Repeated turns are one delegation.
    const id = start.role === 'worker'
      ? start.messages?.find(m => m.source === 'delegation_briefing')?.delegationId : undefined;
    if (start.role === 'worker') {
      assert.ok(id);
      if (!branches.has(id)) branches.set(id, branches.size);
    }
    const end = ends.get(start.id);
    const response = end?.responses?.[0];
    if (end?.usage) {
      input += end.usage.inputTokens;
      total += end.usage.totalTokens;
    } else missing++;
    const supervisor = start.messages?.some(m => m.id?.startsWith('supervisor-context:'));
    for (const [index, m] of (start.messages ?? []).entries()) {
      if (m.lane === 'evidence') {
        assert.ok(supervisor && m.id);
        const note = byId.get(m.id);
        if (note) {
          assert.equal(m.delegationId, note.scope.delegationId);
          assertVisibleText(m.content, note.message.content);
          assert.deepEqual(m.tool_calls?.map(({ name, args, id }) => ({ name, args, id })), note.message.tool_calls);
          const receipts = start.messages!.slice(index + 1, index + 1 + note.results.length);
          assert.ok(receipts.every(r => r.lane === 'evidence' && r.delegationId === m.delegationId));
          assert.deepEqual(receipts.map(r => [r.type, r.name, r.tool_call_id, r.status]),
            note.results.map(r => [r.type, r.name, r.tool_call_id, r.status]));
          receipts.forEach((r, i) => assertVisibleText(r.content, note.results[i].content));
          direct.add(m.id);
        } else if (m.type === 'ai') {
          assert.ok(!m.tool_calls?.length && m.delegationId);
          const execution = executions[branches.get(m.delegationId)!];
          assert.ok(execution?.delivery);
          assertVisibleText(m.content, execution.delivery.text);
          directDeliveries.add(execution.messageId);
        }
      }
      if (m.type !== 'tool' || m.name !== 'query_agent_messages' || m.status === 'error') continue;
      // Later decisions replace this query result with a plain text notice.
      if (!m.content.trimStart().startsWith('{')) continue;
      assert.ok(supervisor);
      const query = start.messages?.flatMap(a => a.tool_calls ?? [])
        .find(c => c.id === m.tool_call_id && c.name === m.name);
      assert.ok(query);
      const records = JSON.parse(m.content).records as Lookup[];
      const fullRead: boolean = query.args.detail === 'full';
      assert.equal(new Set(records.map(r => r.message_id)).size, records.length);
      for (const record of records) {
        if (record.kind === 'delivery') {
          const source = deliveriesByMessage.get(record.message_id);
          assert.ok(source);
          assert.deepEqual(record.scope, source.delivery.scope);
          const text = deliveryText(source.delivery.text, record, query.args);
          assert.deepEqual(record.delivery, { ...source.delivery, text });
          assert.deepEqual(record.deliverables, source.deliverables);
          shownDeliveries.add(record.message_id);
          continue;
        }
        const source = byId.get(record.message_id);
        assert.ok(source);
        assert.deepEqual(record.scope, source.scope);
        const note = { message: source.message, results: source.results };
        assert.deepEqual({ message: record.message, results: record.results }, projection(note, fullRead));
        visible.set(record.message_id, note);
      }
    }
    if (!response) continue;
    const calls = response.tool_calls ?? [];
    if (id) {
      const branch = branches.get(id)!;
      if (!calls.length) {
        timeline.push({ branch, delivery: response.content });
        continue;
      }
      turns++;
      const text = response.content.trim();
      const remarks = text ? [text] : [];
      const batch = sameBatch(starts, start, id, response);
      if (text) {
        notes++;
        if (!seen.has(id)) opening++;
        if (executions[branch]) {
          assert.ok(batch);
          expected.set(id, [...(expected.get(id) ?? []), batch]);
        }
      }
      seen.add(id);
      const results = calls.map(call => {
        const data = batch?.results.find(r => r.tool_call_id === call.id)?.content ?? '(no result)';
        if (!evidence.includes(data)) evidence.push(data);
        return { tool: call.name, args: call.args, evidence: evidence.indexOf(data) };
      });
      timeline.push({ branch, remarksBeforeResults: remarks, results });
    } else if (supervisor) {
      for (const call of calls) {
        if (call.name === 'delegate_capability' && !refused.has(call.id ?? '')) {
          timeline.push({ briefing: call.args.briefing });
        }
        if (call.name === 'query_agent_messages') {
          queries++;
          if (call.args.detail === 'full') full++;
          const { delegation_id, ...query } = call.args;
          timeline.push({ query, branch: branches.get(String(delegation_id)) ?? -1 });
        }
      }
    }
  }
  assert.deepEqual(published, expected);
  const delivered = [...published.values()].flat();
  const shown = [...visible.values()];
  const pairs = (batches: WorkerBatch[]) => batches.reduce((n, batch) => n + batch.results.length, 0);
  const card = { task: task.id, request: task.request, key: task.key, timeline, evidence,
    final: result.finalText, outcome: result.outcome, interrupted: result.interrupted };
  const id = createHash('sha256').update(trace).update(JSON.stringify(card)).digest('hex').slice(0, 12);
  const label = judgments ? labelSchema.parse(labels[id]) : undefined;
  if (label) {
    for (const [n, max] of [[label.findings, notes], [label.unsupported, notes], [label.redundantQueries, queries],
      [label.redundantDelegations, Math.max(0, branches.size - 1)]]) {
      assert.ok(n <= max, id);
    }
  }
  const deliveries = deliveryCards(task.request, executions);
  return { id, card, deliveries, spec, kind: task.kind, stats: {
    turns, notes, opening, middle: notes - opening, queries, full,
    published: delivered.length, pairs: pairs(delivered), direct: direct.size, shown: shown.length, shownPairs: pairs(shown),
    delegations: branches.size, returnedDeliveries: deliveries.length,
    directDeliveries: directDeliveries.size, shownDeliveries: shownDeliveries.size,
    ...(deliveryLabels && { completeDeliveries: deliveries.filter(d => deliveryLabels[d.id]).length }),
    input, total, missing, ms, ...label,
  } };
}

const rows = readdirSync(dir).filter(f => /-\d+\.json$/.test(f)).map(review);
assert.ok(rows.length && new Set(rows.map(r => r.id)).size === rows.length);
const first = rows[0].spec;
const suite = suites[first.suite as keyof typeof suites];
const keys = Array.from({ length: first.repeats }, (_, i) => suite.map(task => task.id + '-' + i)).flat();
assert.deepEqual(rows.map(r => r.spec.key).sort(), keys.sort(), 'Incomplete or mixed sample set');
for (const { spec } of rows) {
  assert.equal(spec.key, spec.task + '-' + spec.i);
  for (const field of ['suite', 'repeats', 'inputs', 'profile', 'model', 'output', 'budget']) {
    assert.deepEqual(spec[field], first[field]);
  }
}
function writeCards(file: string, entries: { id: string; card: object }[]) {
  const cards = Object.fromEntries(entries.map(({ id, card }) => [id, card] as const)
    .sort(([a], [b]) => a.localeCompare(b)));
  assert.equal(Object.keys(cards).length, entries.length, 'Duplicate card ID');
  writeFileSync(join(dir, file), JSON.stringify(cards), { mode: 0o600 });
  return Object.keys(cards).sort();
}

const deliveryIds = writeCards('delivery-cards.json', rows.flatMap(r => r.deliveries));
const ids = writeCards('cards.json', rows);
if (judgments) {
  assert.deepEqual(Object.keys(labels).sort(), ids);
  if (deliveryLabels) assert.deepEqual(Object.keys(deliveryLabels).sort(), deliveryIds);
  // Only counters and labels leave the local trace directory.
  const scores = rows.map(({ spec, id, stats }) => ({ key: spec.key, id, ...stats }))
    .sort((a, b) => a.key.localeCompare(b.key));
  writeFileSync(join(dir, 'scores.json'), JSON.stringify(scores), { mode: 0o600 });
  const checks = rows.filter(r => r.kind !== 'complete');
  console.log('Corrections and gaps resolved', checks.filter(r => r.stats.resolved).length, '/', checks.length);
}
const totals = Object.fromEntries(Object.keys(rows[0].stats).map(field =>
  [field, rows.reduce((n, r) => n + Number(r.stats[field as keyof typeof r.stats]), 0)]));
console.log('Production', rows.length, JSON.stringify(totals));
if (deliveryLabels) console.log('Complete Worker deliveries',
  totals.delegations ? totals.completeDeliveries + '/' + totals.delegations : 'N/A');
