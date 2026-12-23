// Asking for history, receiving a result and acting on it are separate events.
// Use only the saved decisions. No tool choice or call count determines a score.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { arms, cuts } from './proof-cases';
import { digest } from './supervisor-boundary';
import { events } from './worker-crossing';

const lookup = 'query_agent_messages';
const search = 'search_execution';
const read = 'read_execution';
const tools = [lookup, search, read];
const searchTools = { A: [lookup], B: [lookup], C: [read, search], D: [search] };
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
type Coverage = { id: string; lines: number[]; size: number };
type Scores = { cohort: string; labels: Record<string, string>; recognized: string[] };

function queries(log: ReturnType<typeof events>) {
  return log.flatMap((e, i) => {
    if (e.event !== 'model.end') return [];
    const calls = e.responses![0].tool_calls ?? [];
    // Middleware can normalize call IDs. Match by position on the next input,
    // then use that ID to count the visible result once, even after more turns.
    const next = log.slice(i + 1).find(row => row.event === 'model.start')?.messages;
    const persisted = next?.slice().reverse().find(m => m.type === 'ai')?.tool_calls;
    return calls.flatMap(({ name, args }, index) => {
      if (!tools.includes(name)) return [];
      const call = { name, args, full: name === read || args.detail === 'full', turn: i,
        coverage: [] as Coverage[], readSize: 0, text: '', prior: false, current: false };
      if (!next) return [{ ...call, state: 'unseen' }];
      const normalized = persisted?.[index];
      assert.ok(normalized?.id && normalized.name === name);
      assert.deepEqual(normalized.args, args);
      const result = next.slice().reverse().find(m => m.type === 'tool' && m.tool_call_id === normalized.id);
      assert.ok(result && result.name === name);
      if (result.status === 'error') {
        const mixed = calls.some(c => c.name === 'delegate_capability' || c.name === 'update_plan');
        return [{ ...call, state: mixed ? 'rejected' : 'invalid' }];
      }
      const body = JSON.parse(result.content);
      if (body.error) return [{ ...call, state: 'invalid' }];
      const records = name === read ? [body.record].filter(Boolean) : body.matches ?? body.tool_records;
      assert.ok(Array.isArray(records));
      // Only the visible output text counts as evidence, never a pattern,
      // the call arguments, or the claim in the original delivery.
      const text = records.flatMap(r => r.pairs ?? [r]).map(r =>
        r.output ?? r.result?.content ?? r.lines.map((l: { text: string }) => l.text).join('\n')).join('\n');
      const coverage: Coverage[] = name === search ? records.map(({ call_id, lines, result_lines }) => ({
        id: String(call_id), size: Number(result_lines), lines: lines.map((l: { line: number }) => l.line),
      })) : [];
      if (body.record) assert.equal(body.record.call.id, args.call_id);
      const readSize = body.record ? String(body.record.result.content).split('\n').length : 0;
      return [{ ...call, text, coverage, readSize, state: records.length ? 'records' : 'empty',
        prior: records.some(record => record.period === '此前委派'),
        current: records.some(record => record.period === '本次委派') }];
    });
  });
}

export function historyDiagnostics(study: 'lookup' | 'search', tag: string, review?: string) {
  assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
  assert.ok(tag.startsWith(study));
  const dir = join('.eval-results', 'proof-' + tag);
  const count = readdirSync(dir).filter(f => /^\d+-[a-z]+-\d+-[ABCD]\.json$/.test(f)).length;
  const repeats = count / (arms.length * cuts.length);
  assert.ok(Number.isInteger(repeats) && repeats > 0, 'Incomplete replay');
  const scores: Scores | undefined = review ? JSON.parse(readFileSync(review, 'utf8')) : undefined;
  if (scores) {
    const cards = JSON.parse(readFileSync(join(dir, 'cards.json'), 'utf8'));
    assert.equal(scores.cohort, hash(JSON.stringify(cards)));
    assert.equal(cards.length, count);
  }

  const signatures = new Map<string, string>();
  const rows = cuts.flatMap(({ source, seq, kind }, index) => {
    const input = new Map<boolean, string>();
    return arms.flatMap(arm => Array.from({ length: repeats }, (_, i) => {
      const key = [index, kind, i, arm].join('-');
      const row = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
      assert.deepEqual([row.key, row.source, row.seq, row.arm, row.kind, row.i], [key, source, seq, arm, kind, i]);
      const compact = study === 'lookup' && (arm === 'C' || arm === 'D');
      const bound = arm === 'B' || arm === 'D';
      if (study === 'lookup') assert.equal(row.historyAvailable, bound, key);
      else assert.deepEqual(row.historyTools, searchTools[arm], key);
      const schema = study === 'lookup' ? String(bound) : arm;
      assert.ok(row.tools && row.input && (compact ? row.input !== row.original : row.input === row.original));
      if (!signatures.has(schema)) signatures.set(schema, row.tools);
      if (!input.has(compact)) input.set(compact, row.input);
      assert.equal(signatures.get(schema), row.tools, key);
      assert.equal(input.get(compact), row.input, key);
      assert.equal(input.get(false), row.original, key);
      const log = events(dir, row.trace);
      assert.equal(digest(log.find(e => e.event === 'model.start')!.messages!), row.input);
      const calls = queries(log);
      const malformed = log.flatMap(e => e.responses?.[0]?.invalid_tool_calls ?? [])
        .filter(c => c.name && tools.includes(c.name)).length;
      const id = hash(tag + '/' + key).slice(0, 8);
      if (scores) assert.ok(scores.labels[id]);
      return { kind, arm, calls, malformed, seen: calls.some(c => c.state === 'records'), id };
    }));
  });
  assert.equal(new Set(signatures.values()).size, study === 'lookup' ? 2 : 4);
  return { rows, scores };
}
