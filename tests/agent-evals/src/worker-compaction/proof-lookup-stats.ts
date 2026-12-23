// Diagnostic only. Asking for history, seeing a result and acting on it are
// separate events. Neither a query nor any other route determines a score.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { arms, cuts } from './proof-cases';
import { digest } from './supervisor-boundary';
import { events } from './worker-crossing';

const [, , tag, review] = process.argv;
assert.match(tag ?? '', /^lookup[a-z0-9_-]*$/i);
const dir = join('.eval-results', 'proof-' + tag);
const count = readdirSync(dir).filter(f => /^\d+-[a-z]+-\d+-[ABCD]\.json$/.test(f)).length;
const repeats = count / (arms.length * cuts.length);
assert.ok(Number.isInteger(repeats) && repeats > 0, 'Incomplete replay');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const scores = review && JSON.parse(readFileSync(review, 'utf8'));
if (scores) {
  const cards = JSON.parse(readFileSync(join(dir, 'cards.json'), 'utf8'));
  assert.equal(scores.cohort, hash(JSON.stringify(cards)));
  assert.equal(cards.length, count);
}

const name = 'query_agent_messages';
function queries(log: ReturnType<typeof events>) {
  return log.flatMap((e, i) => {
    if (e.event !== 'model.end') return [];
    const response = e.responses![0];
    const calls = response.tool_calls ?? [];
    // IDs can be normalized by middleware. Use the persisted call at the
    // same position on the next request, and count that result exactly once.
    const next = log.slice(i + 1).find(row => row.event === 'model.start')?.messages;
    const persisted = next?.slice().reverse().find(m => m.type === 'ai')?.tool_calls;
    return calls.flatMap((call, index) => {
      if (call.name !== name) return [];
      const full = call.args.detail === 'full';
      if (!next) return [{ full, state: 'unseen' }];
      const normalized = persisted?.[index];
      assert.ok(normalized?.id && normalized.name === name);
      assert.deepEqual(normalized.args, call.args);
      const result = next.find(m => m.type === 'tool' && m.tool_call_id === normalized.id);
      assert.ok(result && result.name === name);
      if (result.status === 'error') {
        const mixed = calls.some(c => c.name === 'delegate_capability' || c.name === 'update_plan');
        return [{ full, state: mixed ? 'rejected' : 'invalid' }];
      }
      const { tool_records } = JSON.parse(result.content);
      assert.ok(Array.isArray(tool_records));
      return [{ full, state: tool_records.length ? 'records' : 'empty',
        prior: tool_records.some(record => record.period === '此前委派') }];
    });
  });
}

const signatures = new Map<boolean, string>();
const rows = cuts.flatMap(({ source, seq, kind }, index) => {
  const input = new Map<boolean, string>();
  return arms.flatMap(arm => Array.from({ length: repeats }, (_, i) => {
    const key = [index, kind, i, arm].join('-');
    const row = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
    assert.deepEqual([row.key, row.source, row.seq, row.arm, row.kind, row.i], [key, source, seq, arm, kind, i]);
    const compact = arm === 'C' || arm === 'D';
    const bound = arm === 'B' || arm === 'D';
    assert.equal(row.historyAvailable, bound, key);
    assert.ok(row.tools && row.input && (compact ? row.input !== row.original : row.input === row.original));
    if (!signatures.has(bound)) signatures.set(bound, row.tools);
    if (!input.has(compact)) input.set(compact, row.input);
    assert.equal(signatures.get(bound), row.tools, key);
    assert.equal(input.get(compact), row.input, key);
    assert.equal(input.get(false), row.original, key);
    const log = events(dir, row.trace);
    assert.equal(digest(log.find(e => e.event === 'model.start')!.messages!), row.input);
    const calls = queries(log);
    const malformed = log.flatMap(e => e.responses?.[0]?.invalid_tool_calls ?? []).filter(c => c.name === name).length;
    const id = hash(tag + '/' + key).slice(0, 8);
    if (scores) assert.ok(scores.labels[id]);
    return { kind, arm, calls, malformed, seen: calls.some(c => c.state === 'records'), id };
  }));
});
assert.notEqual(signatures.get(true), signatures.get(false));
console.table([...new Set(cuts.map(c => c.kind)), 'all'].flatMap(kind => arms.map(arm => {
  const group = rows.filter(r => r.arm === arm && (kind === 'all' || r.kind === kind));
  const seen = group.filter(r => r.seen);
  const calls = group.flatMap(r => r.calls);
  const full = calls.filter(c => c.full).length;
  const outcomes = new Map<string, number>();
  if (scores) for (const { id } of seen) {
    const label = scores.labels[id];
    outcomes.set(label, (outcomes.get(label) ?? 0) + 1);
  }
  return { kind, arm, n: group.length, asked: group.filter(r => r.calls.length).length, seen: seen.length,
    priorSeen: seen.filter(r => r.calls.some(c => 'prior' in c && c.prior)).length,
    calls: calls.length, compact: calls.length - full, full, malformed: group.reduce((n, r) => n + r.malformed, 0),
    ...Object.fromEntries(['records', 'empty', 'invalid', 'rejected', 'unseen'].map(state =>
      [state, calls.filter(c => c.state === state).length])),
    ...(scores && kind !== 'all' && {
      outcomes: [...outcomes].sort().map(([code, n]) => code + '=' + n).join(' '),
      identified: seen.filter(r => scores.recognized?.includes(r.id)).length,
    }) };
})));
