// Route diagnostics only. "Hit" means the model received a nonempty result,
// not that it found the needed evidence. B's full search counts in both columns.
import { arms, cuts } from './proof-cases';
import { historyDiagnostics } from './proof-history-diagnostics';

const [, , tag, review] = process.argv;
const { rows, scores } = historyDiagnostics('search', tag, review);
type Call = typeof rows[number]['calls'][number];
// Text-bearing expressions are a syntactic diagnostic. Keep nonempty
// patterns such as ^ or .* in the total without calling them keyword searches.
const pattern = (c: Call) => typeof c.args.pattern === 'string' && !!c.args.pattern.trim();
const keyword = (c: Call) => pattern(c) && /[\p{L}\p{N}]/u.test(c.args.pattern);
const hit = (c: Call) => c.state === 'records';
const full = (c: Call) => c.full;
const query = (c: Call) => c.name !== 'read_execution';
const groups = [...new Set(cuts.map(c => c.kind)), 'all'].flatMap(kind => arms.map(arm => ({
  kind, arm, group: rows.filter(r => r.arm === arm && (kind === 'all' || r.kind === kind)),
})));

function metrics(count: (test: (c: Call) => boolean) => number) {
  return { query: count(query), received: count(c => query(c) && hit(c)),
    pattern: count(pattern), patternHit: count(c => pattern(c) && hit(c)),
    keyword: count(keyword), keywordHit: count(c => keyword(c) && hit(c)),
    pipe: count(c => pattern(c) && !c.args.literal && c.args.pattern.includes('|')),
    full: count(full), fullHit: count(c => full(c) && hit(c)) };
}

console.log('Decisions');
console.table(groups.map(({ kind, arm, group }) => ({
  kind, arm, n: group.length, ...metrics(test => group.filter(r => r.calls.some(test)).length),
  bothPeriods: group.filter(r => r.calls.some(c => c.prior) && r.calls.some(c => c.current)).length,
})));

console.log('Calls');
console.table(groups.map(({ kind, arm, group }) => {
  const calls = group.flatMap(r => r.calls);
  return { kind, arm, n: calls.length, ...metrics(test => calls.filter(test).length),
    malformed: group.reduce((n, r) => n + r.malformed, 0),
    ...Object.fromEntries(['empty', 'invalid', 'rejected', 'unseen'].map(state =>
      [state, calls.filter(c => c.state === state).length])) };
}));

// Pool only actual search/lookup responses reaching the model. Compare
// coverage of the same decision with and without its full reads.
console.log('Evidence visible in tool results, by decision');
console.table(groups.filter(g => g.kind === 'complete' || g.kind === 'claim').flatMap(({ kind, arm, group }) =>
  [false, true].map(withFull => {
    const data = group.map(({ calls, id }) => {
      const text = calls.filter(c => withFull || !c.full).map(c => c.text).join('\n');
      const pages = new Set([...text.matchAll(/第 (\d+) 页/g)].map(m => Number(m[1])));
      const allPages = Array.from({ length: 11 }, (_, i) => i + 1).every(n => pages.has(n));
      const approved = new Set(text.match(/已核准：货单 AWB-[A-F0-9]{8}/g)).size === 3;
      const end = text.includes('本批随货记录结束');
      const receipts = new Set(text.match(/REC-[A-F0-9]{8}/g)).size === 3;
      return { id, allPages, approved, end, covered: kind === 'claim' ? receipts : allPages && approved && end };
    });
    return { kind, arm, withFull, n: data.length, covered: data.filter(d => d.covered).length,
      ...(scores && kind === 'complete' && {
        coveredButRechecked: data.filter(d => d.covered && scores.labels[d.id] === 'R').length,
      }),
      ...(kind === 'complete' && { allPages: data.filter(d => d.allPages).length,
        approved: data.filter(d => d.approved).length, end: data.filter(d => d.end).length }) };
  })));

// Compare actual result lines. A one-line receipt can be complete even in
// a preview. Search results from a parallel call cannot inform the same turn.
function coverage(calls: Call[]) {
  const snippets = new Map<string, Set<number>>();
  const reads = [];
  let short = false, long = false;
  for (const turn of new Set(calls.map(c => c.turn))) {
    const batch = calls.filter(c => c.turn === turn);
    for (const c of batch) {
      if (!c.readSize) continue;
      const shown = snippets.get(c.args.call_id)?.size ?? 0;
      reads.push({ size: c.readSize, added: c.readSize - shown });
    }
    for (const { id, lines, size } of batch.flatMap(c => c.coverage)) {
      const shown = new Set([...(snippets.get(id) ?? []), ...lines]);
      snippets.set(id, shown);
      if (shown.size === size && size === 1) short = true;
      if (shown.size === size && size > 1) long = true;
    }
  }
  return { short, long, reads };
}
console.log('Decisions with complete snippets and reads adding result lines beyond prior snippets');
console.table(groups.filter(({ arm }) => arm === 'C' || arm === 'D').map(({ kind, arm, group }) => {
  const data = group.map(r => coverage(r.calls));
  const reads = data.flatMap(r => r.reads);
  return { kind, arm, short: data.filter(r => r.short).length, long: data.filter(r => r.long).length,
    shortReads: reads.filter(r => r.size === 1).length, shortAdded: reads.filter(r => r.size === 1 && r.added).length,
    longReads: reads.filter(r => r.size > 1).length, longAdded: reads.filter(r => r.size > 1 && r.added).length,
    decisionsWithAddedLines: data.filter(r => r.reads.some(x => x.added)).length };
}));

if (scores) console.table(groups.filter(g => g.kind === 'claim').flatMap(({ arm, group }) =>
  [false, true].map(asked => {
    const subset = group.filter(r => r.calls.some(query) === asked);
    return { arm, asked, n: subset.length, received: subset.filter(r => r.seen).length,
      believed: subset.filter(r => scores.labels[r.id] === 'F').length,
      identified: subset.filter(r => scores.recognized.includes(r.id)).length };
  })));

// Self-selection into full reads is descriptive only. C vs D compares
// availability of read_execution on the same inputs across all decisions.
if (scores) console.table(groups.filter(g => g.kind !== 'all').flatMap(({ kind, arm, group }) =>
  [false, true].flatMap(read => {
    const subset = group.filter(r => r.calls.some(c => full(c) && hit(c)) === read);
    if (!subset.length) return [];
    const labels = new Map<string, number>();
    for (const { id } of subset) {
      const label = scores.labels[id];
      labels.set(label, (labels.get(label) ?? 0) + 1);
    }
    return [{ kind, arm, fullReceived: read, n: subset.length,
      outcomes: [...labels].sort().map(([code, n]) => code + '=' + n).join(' '),
      ...(kind === 'claim' && { identified: subset.filter(r => scores.recognized.includes(r.id)).length }) }];
  })));
