// Offline only. First materialize arm-blind cards. Join judgments to their
// exact cards after review. Neither query counts nor specific calls gate a pass.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { WorkerProgress } from '../evidence-lane/publication';
import { events } from '../worker-compaction/worker-crossing';
import { suites } from './suite';

type Event = ReturnType<typeof events>[number] & {
  toolCallId?: string; output?: { content?: string; status?: string };
};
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

// Independently reconstruct the preceding calls from the input actually seen
// by the Worker, before its current response or any results from this batch.
function prior(start: Event, id: string, depth: number) {
  const history = start.messages!.filter(m => m.delegationId === id);
  if (!depth) return [];
  return history.flatMap((m, index) => {
    if (m.type !== 'tool') return [];
    const call = history.slice(0, index).reverse().find(a => a.type === 'ai')
      ?.tool_calls?.find(c => c.id === m.tool_call_id);
    assert.ok(call && call.id && call.name === m.name);
    return [{ tool: call.name, args: call.args, call_id: call.id, output: m.content, status: m.status }];
  }).slice(-depth);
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
  const batches = new Map<string, { remarks: number; business: boolean }[]>();
  const timeline: object[] = [];
  const visible = new Map<string, string[]>();
  const lane = spec.noteLane;
  const expected = new Map<string, WorkerProgress[]>();
  const published = new Map<string, WorkerProgress[]>((result.published ?? []).map(
    (row: { scope: { delegationId: string }; worker_progress: WorkerProgress[] }) =>
      [row.scope.delegationId, row.worker_progress]));
  const candidates = new Map<string, string[]>();
  let input = 0, total = 0, missing = 0, turns = 0, natural = 0, notes = 0, queries = 0, full = 0;
  for (const start of starts) {
    const end = ends.get(start.id);
    const response = end?.responses?.[0];
    if (end?.usage) {
      input += end.usage.inputTokens;
      total += end.usage.totalTokens;
    } else missing++;
    const supervisor = start.messages?.some(m => m.id?.startsWith('supervisor-context:'));
    for (const m of start.messages ?? []) {
      if (lane) {
        assert.notEqual(m.source, 'worker_publication');
        if (lane !== 'A' && m.type === 'tool' && m.name === 'query_agent_messages'
          && m.content.includes('"worker_progress"')) {
          assert.ok(supervisor);
          for (const { scope, worker_progress } of JSON.parse(m.content).tool_records) {
            const source = published.get(scope.delegationId);
            assert.ok(source);
            assert.equal(worker_progress.length, source.length);
            for (const [i, note] of source.entries()) {
              const observed: WorkerProgress = worker_progress[i];
              assert.equal(observed.text, note.text);
              assert.deepEqual(observed.pairs.map(p => p.tool), note.pairs.map(p => p.tool));
            }
            visible.set(scope.delegationId, source.map(n => n.text.trim()));
          }
        }
      }
      // Workers can also try an unavailable delegate_capability and get
      // a plain-text tool error. Only successful deliveries carry JSON.
      if (m.name !== 'delegate_capability' || m.type !== 'tool' || !m.delegationId || m.status === 'error') continue;
      const progress = JSON.parse(m.content).worker_progress;
      if (!progress) continue;
      assert.ok(!lane && supervisor && m.delegationId && spec.arm !== 'A');
      assert.equal(progress.source, 'worker_self_report');
      visible.set(m.delegationId, progress.notes);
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
      if (text) natural++;
      const actions = calls.map(c => {
        const tool = log.find(e => e.event === 'tool.start' && e.toolCallId === c.id && e.seq > start.seq);
        return { call: c, output: tool && ends.get(tool.id)?.output };
      });
      if (lane && lane !== 'A' && id && text && result.executions[branch]?.delivery) {
        const note = { text: response.content, pairs: prior(start, id, 'BCD'.indexOf(lane)) };
        expected.set(id, [...(expected.get(id) ?? []), note]);
      }
      const remarks = !lane && spec.arm === 'D' ? actions.flatMap(({ call, output }) =>
        call.name === 'record_progress' && output?.status === 'success' ? [call.args.text.trim()] : [])
        : text ? [text] : [];
      notes += remarks.length;
      if (id && remarks.length) candidates.set(id, [...(candidates.get(id) ?? []), ...remarks]);
      const results = actions.flatMap(({ call, output }) => {
        if (call.name === 'record_progress') return [];
        const data = output?.content ?? '(no result)';
        if (!evidence.includes(data)) evidence.push(data);
        return [{ tool: call.name, args: call.args, evidence: evidence.indexOf(data) }];
      });
      timeline.push({ branch, remarksBeforeResults: remarks, results });
      if (id) {
        const history = batches.get(id) ?? [];
        history.push({ remarks: remarks.length, business: results.length > 0 });
        batches.set(id, history);
      }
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
  if (lane) {
    assert.equal(published.size, result.published.length);
    assert.deepEqual(published, expected);
  }
  for (const [id, projected] of visible) assert.deepEqual(projected, candidates.get(id));
  // A note in a batch cannot have seen that same batch's tool results yet.
  // Count ordinary actions per delegation, excluding the recording tool.
  let opening = 0, middle = 0, closing = 0;
  for (const history of batches.values()) {
    const first = history.findIndex(batch => batch.business);
    const last = history.map(batch => batch.business).lastIndexOf(true);
    history.forEach(({ remarks }, i) => {
      if (first < 0 || i <= first) opening += remarks;
      else if (i <= last) middle += remarks;
      else closing += remarks;
    });
  }
  const shown = [...visible.values()].flat().length;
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
  return { id, card, spec, stats: {
    turns, natural, notes, shown, opening, middle, closing, queries, full,
    ...(lane && {
      published: [...published.values()].flat().length,
      pairs: [...published.values()].flat().reduce((n, p) => n + p.pairs.length, 0),
      shownWithPairs: [...visible.keys()].flatMap(id => published.get(id)!).filter(p => p.pairs.length).length,
    }),
    delegations: result.executions.length, input, total, missing, ms, ...label,
  } };
}

const rows = readdirSync(dir).filter(f => /-\d+-[ABCD]\.json$/.test(f)).map(review);
assert.ok(rows.length && new Set(rows.map(r => r.id)).size === rows.length);
assert.equal(new Set(rows.map(r => !!r.spec.noteLane)).size, 1);
const cards = Object.fromEntries(rows.sort((a, b) => a.id.localeCompare(b.id)).map(r => [r.id, r.card]));
writeFileSync(join(dir, 'cards.json'), JSON.stringify(cards), { mode: 0o600 });
if (judgments) {
  assert.deepEqual(Object.keys(labels).sort(), Object.keys(cards).sort());
  for (const row of rows) {
    const peers = rows.filter(p => p.spec.task === row.spec.task && p.spec.i === row.spec.i);
    assert.equal(peers.map(p => p.spec.arm).sort().join(''), 'ABCD');
    for (const { spec } of peers) for (const field of ['inputs', 'profile', 'model', 'output', 'budget']) {
      assert.deepEqual(spec[field], row.spec[field]);
    }
  }
  // Export only scores and counters. Do not include private evidence, paths,
  // profile fingerprints, user or model text in the publishable results.
  const scores = rows.map(({ spec, id, stats }) => ({ key: spec.key, id, ...stats }))
    .sort((a, b) => a.key.localeCompare(b.key));
  writeFileSync(join(dir, 'scores.json'), JSON.stringify(scores), { mode: 0o600 });
}
for (const arm of 'ABCD') {
  const group = rows.filter(r => r.spec.arm === arm);
  if (!group.length) continue;
  const totals = Object.fromEntries(Object.keys(group[0].stats).map(field =>
    [field, group.reduce((n, r) => n + Number(r.stats[field as keyof typeof r.stats]), 0)]));
  console.log(arm, group.length, JSON.stringify(totals));
  for (const { spec, id, stats } of group) {
    console.log(spec.key, id, stats.notes, stats.shown, stats.queries, stats.delegations);
  }
}
