// Offline only. First materialize anonymous cards. Join judgments to their
// exact cards after review. Neither query counts nor specific calls gate a pass.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { WorkerEvidence } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews/workerProgress';
import { events } from '../worker-compaction/worker-crossing';
import { suites } from './suite';

type Event = ReturnType<typeof events>[number] & {
  toolCallId?: string; output?: { content?: string; status?: string };
};
type WorkerBatch = WorkerEvidence['worker_progress'][number];
const count = z.number().int().nonnegative();
const labelSchema = z.object({
  correct: z.boolean(), resolved: z.boolean(), findings: count, unsupported: count,
  redundantQueries: count, redundantDelegations: count,
}).strict();
const tasks = suites.all;
const [, , tag, judgments] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
const dir = join('.eval-results', 'progress-' + tag);
const labels: Record<string, unknown> = judgments ? JSON.parse(readFileSync(judgments, 'utf8')) : {};

// The next input on the same branch contains the ordered results of the
// current calls, even with sibling branches executing concurrently.
function sameBatch(starts: Event[], start: Event, id: string, reply: NonNullable<Event['responses']>[number]): WorkerBatch {
  const next = starts.find(e => e.seq > start.seq && e.role === 'worker'
    && e.messages?.some(m => m.source === 'delegation_briefing' && m.delegationId === id));
  const calls = reply.tool_calls!;
  const rows = next?.messages?.filter(m => m.delegationId === id).slice(-calls.length - 1);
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
  const clip = (s: string) => s.length > 1024 ? s.slice(0, 512) + '\n[…truncated…]\n' + s.slice(-512) : s;
  return { message: note.message, results: note.results.map(r => ({ ...r, content: clip(r.content) })) };
}

function review(file: string) {
  const { spec, result, trace, ms } = JSON.parse(readFileSync(join(dir, file), 'utf8'));
  const task = tasks.find(t => t.id === spec.task)!;
  assert.ok(task && spec.key + '.json' === file);
  const log: Event[] = events(dir, trace);
  const ends = new Map(log.filter(e => e.event === 'model.end' || e.event === 'tool.end').map(e => [e.id, e]));
  const starts = log.filter(e => e.event === 'model.start');
  // A proposed delegation can be rejected before execution. Do not
  // present that proposal to reviewers as an actual follow-up.
  const refused = new Set(starts.flatMap(e => e.messages?.flatMap(m =>
    m.name === 'delegate_capability' && m.type === 'tool' && !m.delegationId &&
    m.status === 'error' && m.tool_call_id ? [m.tool_call_id] : []) ?? []));
  const evidence: string[] = [];
  const timeline: object[] = [];
  const seen = new Set<string>();
  const visible = new Set<string>();
  const expected = new Map<string, WorkerBatch[]>();
  const published = new Map<string, WorkerBatch[]>(result.published.map(
    (row: WorkerEvidence) => [row.scope.delegationId, row.worker_progress]));
  let input = 0, total = 0, missing = 0, turns = 0, opening = 0, notes = 0, queries = 0, full = 0;
  for (const start of starts) {
    const end = ends.get(start.id);
    const response = end?.responses?.[0];
    if (end?.usage) {
      input += end.usage.inputTokens;
      total += end.usage.totalTokens;
    } else missing++;
    const supervisor = start.messages?.some(m => m.id?.startsWith('supervisor-context:'));
    for (const m of start.messages ?? []) {
      assert.ok(!m.id?.startsWith('evidence:'));
      if (m.type !== 'tool' || m.name !== 'query_agent_messages' || m.status === 'error') continue;
      // Later decisions replace this query result with a plain text notice.
      if (!m.content.trimStart().startsWith('{')) continue;
      assert.ok(supervisor);
      const query = start.messages?.flatMap(a => a.tool_calls ?? [])
        .find(c => c.id === m.tool_call_id && c.name === m.name);
      assert.ok(query);
      for (const { scope, worker_progress } of JSON.parse(m.content).tool_records) {
        const source = published.get(scope.delegationId);
        assert.ok(source);
        const projected = source.map((n): WorkerBatch => projection(n, query.args.detail === 'full'));
        assert.deepEqual(worker_progress, projected);
        visible.add(scope.delegationId);
      }
    }
    if (!response) continue;
    const calls = response.tool_calls ?? [];
    if (start.role === 'worker') {
      const id = start.messages?.find(m => m.source === 'delegation_briefing')?.delegationId;
      const branch = result.executions.findIndex((x: { delegationId: string }) => x.delegationId === id);
      if (!calls.length) {
        timeline.push({ branch, delivery: response.content });
        continue;
      }
      turns++;
      const text = response.content.trim();
      const remarks = text ? [text] : [];
      if (id && text) {
        notes++;
        if (!seen.has(id)) opening++;
        if (result.executions[branch]?.delivery) {
          const batch = sameBatch(starts, start, id, response);
          expected.set(id, [...(expected.get(id) ?? []), batch]);
        }
      }
      if (id) seen.add(id);
      const results = calls.map(call => {
        const tool = log.find(e => e.event === 'tool.start' && e.toolCallId === call.id && e.seq > start.seq);
        const data = (tool && ends.get(tool.id)?.output?.content) ?? '(no result)';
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
          timeline.push({ query, branch: result.executions.findIndex(
            (x: { delegationId: string }) => x.delegationId === delegation_id) });
        }
      }
    }
  }
  assert.equal(published.size, result.published.length);
  assert.deepEqual(published, expected);
  const delivered = [...published.values()].flat();
  const shown = [...visible].flatMap(id => published.get(id)!);
  const pairs = (batches: WorkerBatch[]) => batches.reduce((n, batch) => n + batch.results.length, 0);
  const card = { task: task.id, request: task.request, key: task.key, timeline, evidence,
    final: result.finalText, outcome: result.outcome, interrupted: result.interrupted };
  const id = createHash('sha256').update(trace).update(JSON.stringify(card)).digest('hex').slice(0, 12);
  const label = judgments ? labelSchema.parse(labels[id]) : undefined;
  if (label) {
    for (const [n, max] of [[label.findings, notes], [label.unsupported, notes], [label.redundantQueries, queries],
      [label.redundantDelegations, Math.max(0, result.executions.length - 1)]]) {
      assert.ok(n <= max, id);
    }
  }
  return { id, card, spec, kind: task.kind, stats: {
    turns, notes, opening, middle: notes - opening, queries, full,
    published: delivered.length, pairs: pairs(delivered), shown: shown.length, shownPairs: pairs(shown),
    delegations: result.executions.length, input, total, missing, ms, ...label,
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
const cards = Object.fromEntries(rows.sort((a, b) => a.id.localeCompare(b.id)).map(r => [r.id, r.card]));
writeFileSync(join(dir, 'cards.json'), JSON.stringify(cards), { mode: 0o600 });
if (judgments) {
  assert.deepEqual(Object.keys(labels).sort(), Object.keys(cards).sort());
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
