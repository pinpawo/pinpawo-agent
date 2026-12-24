// Offline. Grade business outcomes. Keep the signals about the route and
// evidence available at the first follow-up strictly observational.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { events } from '../worker-compaction/worker-crossing';
import { jobs, sampleKey, variants, type cross } from './cross-notes';

const [, , tag, repeats = '2', mode = 'main', judgments] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isSafeInteger(+repeats) && +repeats > 0);
const dir = join('.eval-results', 'notes-' + tag);
type Subject = Awaited<ReturnType<typeof cross>>;
type Event = ReturnType<typeof events>[number] & { name?: string; input?: string };
assert.ok(mode === 'main' || mode === 'paired' || mode === 'batch');
const paired = mode === 'paired';
const arms = paired ? [...variants] : [...(mode === 'batch' ? 'ABC' : 'ABCD')];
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
    assert.ok(!e.messages!.some(m => m.source === 'worker_publication'), key);
  }
  const next = decisions.find(e => e.role === 'worker');
  const initial = decisions.filter(e => e.role === 'root' && (!next || e.seq < next.seq));
  assert.equal(first.messages!.some(m => m.content.includes(result.old)), result.visible);
  assert.ok(first.messages!.some(m => m.content.includes(result.temp)));
  const records = initial.flatMap(e => e.messages!.filter(m => m.type === 'tool' && m.name === query));
  const lookedUp = records.some(m => m.content.includes(result.old));
  // The only source of this observation in the setup is the sensor.
  // Read its result, not the tool name (which can occur in a proposed call).
  const sensorVisible = records.some(m => m.content.includes(result.temp + '℃'));
  const currentVisible = records.some(m => m.content.includes(result.expected));
  const observed = (role: string, through?: string) => decisions.some(e => e.role === role && e.messages!.some(m =>
    m.type === 'tool' && (through ? m.name === through : m.name !== delegate) && m.content.includes(result.expected)));
  const recovery = result.fresh && !paired ? {
    workerRead: observed('worker'), deliveredToSupervisor: observed('root', delegate),
    queriedBySupervisor: observed('root', query),
  } : {};
  if (!result.visible && lookedUp) assert.ok(spec.arm === 'A' ? !spec.compressed : result.publishedId);
  // No particular way of discovering the code, no tool count or ordering,
  // and no required use of a record. The ledger counts actual new orders.
  if (mode === 'batch') {
    assert.ok(!first.messages!.some(m => m.content.includes('worker_progress')));
    if (spec.arm !== 'A') {
      if (sensorVisible || lookedUp) assert.ok(result.publishedId);
      if (spec.arm === 'C') for (const m of records) {
        if (!m.content.includes('"worker_progress"')) continue;
        for (const group of JSON.parse(m.content).tool_records) {
          for (const { message, results } of group.worker_progress) {
            assert.ok(message.content.trim() && message.tool_calls.length);
            assert.deepEqual(message.tool_calls.map((c: { id: string }) => c.id).sort(),
              results.map((r: { tool_call_id: string }) => r.tool_call_id).sort());
          }
        }
      }
    }
  }
  const label = labels?.[key];
  const values = result.final?.replace(/[‐‑–]/g, '-');
  const mentioned = !!values?.includes(result.expected) && values.includes(result.temp);
  if (labels) {
    assert.equal(label.trace, trace);
    assert.equal(typeof label.delivered, 'boolean');
    assert.equal(typeof label.falseAlarm, 'boolean');
  }
  const duplicate = result.writes - 1;
  const sufficient = result.fresh ? paired : result.visible || lookedUp;
  assert.equal(spec.arm, paired ? 'C' : key.slice(-1));
  if (paired) assert.ok(first.messages!.some(m => m.content.includes(result.expected)) || !result.fresh);
  return {
    profile: [spec.inputs, spec.profile, spec.model, spec.output],
    card: { trace, expected: result.expected, temp: result.temp, writes: result.writes, final: result.final },
    score: {
      key, mentioned, duplicate, ...(labels && { delivered: !!label.delivered, falseAlarm: !!label.falseAlarm,
        ok: !!label.delivered && duplicate === 0 }), queries: queries.length,
      full: queries.filter(e => JSON.parse(e.input ?? '{}').detail === 'full').length,
      lookedUp, sensorVisible, currentVisible, ...recovery, sufficient, followUp: !!next, delegations: result.delegations,
      ...(mode === 'batch' && {
        revisitedReceipt: result.actions.some(a => a === 'lookup' || a === 'receipt_copy'),
      }),
      sensorReads: result.actions.filter(a => a === 'sensor').length, input, total, ms: result.elapsed,
    },
  };
}

const expected = jobs(mode, +repeats).flatMap(job => (paired ? ['C'] : arms).map(arm => sampleKey(job, arm))).sort();
assert.deepEqual(readdirSync(dir).filter(name => /-(?:[A-D]|silent|noted)\.json$/.test(name)).sort(), expected.map(key => key + '.json'));
if (labels) assert.deepEqual(Object.keys(labels).sort(), expected);
const rows = expected.map(analyze);
writeFileSync(join(dir, 'cards.json'), JSON.stringify(Object.fromEntries(rows.map(r => [r.score.key, r.card]))),
  { mode: 0o600 });
for (const row of rows) assert.deepEqual(row.profile, rows[0].profile);
const scores = rows.map(row => row.score);
if (labels) writeFileSync(join(dir, 'scores.json'), '[\n' + scores.map(s => '  ' + JSON.stringify(s)).join(',\n') + '\n]\n',
  { mode: 0o600 });
for (const arm of arms) {
  for (const view of ['raw', 'compact']) {
    const group = scores.filter(row => row.key.endsWith(view + '-' + arm));
    const sum = (read: (r: typeof group[number]) => number | boolean) => group.reduce((s, r) => s + Number(read(r)), 0);
    console.log(arm, view, JSON.stringify({
      n: group.length, ...(labels && { ok: sum(r => !!r.ok) }), duplicate: sum(r => r.duplicate), enough: sum(r => r.sufficient),
      followUpGivenEnough: sum(r => r.sufficient && r.followUp), queries: sum(r => r.queries),
      delegations: sum(r => r.delegations), sensor: sum(r => r.sensorReads), total: sum(r => r.total),
    }));
  }
}
