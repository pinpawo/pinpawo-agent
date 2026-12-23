import { arms, cuts } from './proof-cases';
import { historyDiagnostics } from './proof-history-diagnostics';

const [, , tag, review] = process.argv;
const { rows, scores } = historyDiagnostics('lookup', tag, review);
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
    priorSeen: seen.filter(r => r.calls.some(c => c.prior)).length,
    calls: calls.length, compact: calls.length - full, full, malformed: group.reduce((n, r) => n + r.malformed, 0),
    ...Object.fromEntries(['records', 'empty', 'invalid', 'rejected', 'unseen'].map(state =>
      [state, calls.filter(c => c.state === state).length])),
    ...(scores && kind !== 'all' && {
      outcomes: [...outcomes].sort().map(([code, n]) => code + '=' + n).join(' '),
      identified: seen.filter(r => scores.recognized?.includes(r.id)).length,
    }) };
})));
