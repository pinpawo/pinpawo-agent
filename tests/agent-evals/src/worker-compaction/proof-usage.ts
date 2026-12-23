// Count the Supervisor's first input and full decision separately. The Worker
// evidence preparation, if any, is outside this decision trace.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { arms, cuts } from './proof-cases';
import { digest } from './supervisor-boundary';
import { events } from './worker-crossing';

const tag = process.argv[2];
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
const dir = join('.eval-results', 'proof-' + tag);
const files = readdirSync(dir).filter(f => /^\d+-[a-z]+-\d+-[ABCD]\.json$/.test(f));
const repeats = files.length / (arms.length * cuts.length);
assert.ok(Number.isInteger(repeats) && repeats > 0, 'Incomplete replay');

// Read only the trace linked by each saved decision, including malformed replies.
// Extra attempts in the trace directory do not count toward the paired sample.
const decisions = cuts.flatMap(({ kind, source, seq }, index) => {
  let original: string | undefined;
  return arms.flatMap(arm => {
    let input: string | undefined;
    return Array.from({ length: repeats }, (_, i) => {
      const key = [index, kind, i, arm].join('-');
      const row = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
      assert.deepEqual([row.key, row.source, row.seq, row.arm, row.kind, row.i], [key, source, seq, arm, kind, i]);
      original ??= row.original;
      input ??= row.input;
      assert.ok(input && original && row.input === input && row.original === original);
      if (arm === 'A') assert.equal(input, original);
      const log = events(dir, row.trace);
      assert.ok(log[0].event === 'sample.start' && 'sample' in log[0] && log[0].sample === key);
      const starts = log.filter(e => e.event === 'model.start');
      const ends = log.filter(e => e.event === 'model.end');
      assert.ok(starts[0]?.messages && starts.length === row.calls && ends.length === starts.length, key);
      assert.equal(digest(starts[0].messages), input);
      const byId = new Map(ends.map(e => [e.id, e.usage]));
      assert.equal(byId.size, ends.length);
      let first = 0, incoming = 0, outgoing = 0, total = 0;
      for (const { id, role } of starts) {
        const u = byId.get(id);
        assert.ok(role === 'root' && u && 'outputTokens' in u && typeof u.outputTokens === 'number', key);
        assert.equal(u.inputTokens + u.outputTokens, u.totalTokens);
        if (id === starts[0].id) first = u.inputTokens;
        incoming += u.inputTokens;
        outgoing += u.outputTokens;
        total += u.totalTokens;
        byId.delete(id);
      }
      return { kind, arm, calls: starts.length, first, incoming, outgoing, total };
    });
  });
});

console.table([...new Set(cuts.map(c => c.kind)), 'all'].flatMap(kind => arms.map(arm => {
  const group = decisions.filter(d => d.arm === arm && (kind === 'all' || d.kind === kind));
  const sum = (field: 'calls' | 'first' | 'incoming' | 'outgoing' | 'total') =>
    group.reduce((n, d) => n + d[field], 0);
  const n = group.length;
  return { kind, arm, n, calls: sum('calls'), input: sum('incoming'), output: sum('outgoing'), total: sum('total'),
    meanFirstInput: (sum('first') / n).toFixed(1), meanTotal: (sum('total') / n).toFixed(1) };
})));

// Each independent note was generated once and reused across repetitions.
if (tag.startsWith('evidence')) {
  const directory = join(dir, 'notes');
  const prep = cuts.map(({ source }) => {
    const note = JSON.parse(readFileSync(join(directory, source + '.json'), 'utf8'));
    const replies = events(directory, note.trace).filter(e => e.event === 'model.end');
    assert.ok(replies.length === 1 && replies[0].responses?.[0].content === note.text);
    assert.deepEqual(replies[0].usage, note.usage);
    return note.usage;
  });
  const input = prep.reduce((n, u) => n + u.inputTokens, 0);
  const total = prep.reduce((n, u) => n + u.totalTokens, 0);
  console.log('B Worker notes', { calls: prep.length, input, output: total - input, total });
}
