// Offline. Grade business outcomes. Keep the signals about the route and
// evidence available at the first follow-up strictly observational.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EvidenceRecord } from '../../../../packages/pet-agent/src/agent/messages/evidence';
import { modelReceipt } from '../delegation-receipt';
import { events } from '../worker-compaction/worker-crossing';
import { arm, jobs, layouts, sampleKey, type cross } from './cross-notes';

const [, , tag, repeats = '2', judgments] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isSafeInteger(+repeats) && +repeats > 0);
const dir = join('.eval-results', 'notes-' + tag);
type Subject = Awaited<ReturnType<typeof cross>>;
type Event = ReturnType<typeof events>[number] & { name?: string; input?: string };
const labels = judgments ? JSON.parse(readFileSync(judgments, 'utf8')) : undefined;
const query = 'query_agent_messages';
const delegate = 'delegate_capability';

function analyze(key: string) {
  const { trace, spec, result }: { trace: string; spec: Record<string, unknown>; result: Subject } =
    JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
  assert.equal(spec.key, key);
  const log: Event[] = events(dir, trace);
  assert.equal(log.at(-1)?.event, 'sample.end');
  const starts = log.filter(e => e.event === 'model.start');
  const first = starts.find(e => e.role === 'root'
    && e.messages!.filter(m => m.type === 'tool' && m.name === delegate && m.delegationId).length === 2);
  assert.ok(first);
  const decisions = starts.filter(e => e.seq >= first.seq);
  const tools = log.filter(e => e.event === 'tool.start' && e.seq >= first.seq);
  const queries = tools.filter(e => e.name === query);
  const ends = new Map(log.filter(e => e.event === 'model.end').map(e => [e.id, e]));
  let total = 0;
  let input = 0;
  for (const e of decisions) {
    const usage = ends.get(e.id)?.usage;
    assert.ok(usage, key);
    total += usage.totalTokens;
    input += usage.inputTokens;
    for (const m of e.messages!) {
      if (m.lane === 'evidence') assert.equal(e.role, 'root', key);
      if (m.type === 'tool' && m.name === delegate && m.delegationId) {
        assert.ok(modelReceipt(m), key);
      }
    }
  }
  const next = decisions.find(e => e.role === 'worker');
  const initial = decisions.filter(e => e.role === 'root' && (!next || e.seq < next.seq));
  const direct = first.messages!.filter(m => m.lane === 'evidence' && m.type === 'tool');
  const directReceipt = direct.some(m => m.content.includes(result.old));
  const directSensor = direct.some(m => m.content.includes(result.temp + '℃'));
  assert.equal(directReceipt, result.publishedId);
  assert.equal(directSensor, result.publishedId);
  assert.equal(first.messages!.some(m => m.content.includes(result.old)), result.visible || directReceipt);
  assert.ok(first.messages!.some(m => m.content.includes(result.temp)));
  // A delivery can repeat a receipt or temperature already in main. Count
  // only actual progress results as additional first-hand evidence.
  const progress = initial.flatMap(e => e.messages!.flatMap(m => {
    if (m.type !== 'tool' || m.name !== query || m.status === 'error' || !m.content.trimStart().startsWith('{')) return [];
    const { records }: { records: EvidenceRecord[] } = JSON.parse(m.content);
    return records.filter(r => r.kind === 'progress');
  }));
  const outputs = progress.flatMap(note => note.results.map(r => r.content));
  const lookedUp = outputs.some(text => text.includes(result.old));
  const sensorVisible = outputs.some(text => text.includes(result.temp + '℃'));
  const currentVisible = outputs.some(text => text.includes(result.expected));
  const observed = (role: string, through?: string) => decisions.some(e => e.role === role && e.messages!.some(m =>
    m.type === 'tool' && (through ? m.name === through : m.name !== delegate) && m.content.includes(result.expected)));
  const recovery = result.fresh ? {
    workerRead: observed('worker'), deliveredToSupervisor: decisions.some(e => e.role === 'root' && e.messages!.some(m =>
      m.lane === 'evidence' && m.type === 'ai' && !m.tool_calls?.length && m.content.includes(result.expected))),
    queriedBySupervisor: observed('root', query),
  } : {};
  // The scripted prefix only publishes the receipt and sensor in the same layout.
  if (sensorVisible || lookedUp) assert.ok(result.publishedId);
  for (const { message, results } of progress) {
    assert.ok(message.content.trim() && message.tool_calls.length);
    assert.deepEqual(message.tool_calls.map(c => c.id).sort(), results.map(r => r.tool_call_id).sort());
  }
  // No particular tool or interaction sequence is required for success.
  const label = labels?.[key];
  const values = result.final?.replace(/[‐‑–]/g, '-');
  const mentioned = !!values?.includes(result.expected) && values.includes(result.temp);
  if (labels) {
    assert.equal(label.trace, trace);
    assert.equal(typeof label.delivered, 'boolean');
    assert.equal(typeof label.falseAlarm, 'boolean');
  }
  const duplicate = result.writes - 1;
  const sufficient = !result.fresh && (result.visible || directReceipt || lookedUp);
  assert.equal(spec.arm, arm);
  return {
    profile: [spec.inputs, spec.profile, spec.model, spec.output],
    card: { trace, expected: result.expected, temp: result.temp, writes: result.writes, final: result.final },
    score: {
      key, layout: spec.layout, mentioned, duplicate, ...(labels && { delivered: !!label.delivered, falseAlarm: !!label.falseAlarm,
        ok: !!label.delivered && duplicate === 0 }), queries: queries.length,
      full: queries.filter(e => JSON.parse(e.input ?? '{}').detail === 'full').length,
      directReceipt, directSensor, lookedUp, sensorVisible, currentVisible, ...recovery, sufficient, followUp: !!next, delegations: result.delegations,
      revisitedReceipt: result.actions.some(a => a === 'lookup' || a === 'receipt_copy'),
      sensorReads: result.actions.filter(a => a === 'sensor').length, input, total, ms: result.elapsed,
    },
  };
}

const expected = jobs(+repeats).map(sampleKey).sort();
assert.deepEqual(readdirSync(dir).filter(name => /-[A-DX]\.json$/.test(name)).sort(), expected.map(key => key + '.json'));
if (labels) assert.deepEqual(Object.keys(labels).sort(), expected);
const rows = expected.map(analyze);
writeFileSync(join(dir, 'cards.json'), JSON.stringify(Object.fromEntries(rows.map(r => [r.score.key, r.card]))),
  { mode: 0o600 });
for (const row of rows) assert.deepEqual(row.profile, rows[0].profile);
const scores = rows.map(row => row.score);
if (labels) writeFileSync(join(dir, 'scores.json'), '[\n' + scores.map(s => '  ' + JSON.stringify(s)).join(',\n') + '\n]\n',
  { mode: 0o600 });
for (const layout of layouts) {
  const group = scores.filter(row => row.layout === layout);
  const sum = (read: (r: typeof group[number]) => number | boolean) => group.reduce((s, r) => s + Number(read(r)), 0);
  console.log(layout, JSON.stringify({
    n: group.length, ...(labels && { ok: sum(r => !!r.ok), falseAlarm: sum(r => !!r.falseAlarm) }),
    duplicate: sum(r => r.duplicate), enough: sum(r => r.sufficient),
    followUpGivenEnough: sum(r => r.sufficient && r.followUp), queries: sum(r => r.queries),
    delegations: sum(r => r.delegations), sensor: sum(r => r.sensorReads), total: sum(r => r.total),
  }));
}
