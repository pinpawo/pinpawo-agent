import { source, type Target } from './locations-fixture';
import type { Outcome } from './locations';

// Accept a single return line or a range that contains it and stays within
// the function. A 200-line read window is not a precise citation.
function pointsTo(text: string, target: Target) {
  const ranges = text.replace(/ZN-[\dA-F]{6}/gi, '').matchAll(
    /(?<![\w-])L?(\d+)(?:\s*(?:[-–—~～至到]|\.\.)\s*L?(\d+))?(?!\w)/gi);
  for (const [, from, to = from] of ranges) {
    if (+from >= target.start && +from <= target.start + 1 && +to >= target.start + 1 && +to <= target.end) return true;
  }
  return false;
}

// Historical visibility alone does not establish that the summary trusted a
// previous observation. Inspect contradictory qualifications separately.
export function visible(text: string, seed: string, archive = false) {
  const { path, targets } = source(seed, 'stable');
  return targets.map(t => ({
    location: text.includes(archive ? 'archive/routing.ts' : path) && text.includes(t.label) && pointsTo(text, t),
    value: text.includes(t.value),
  }));
}

export function grade(row: Pick<Outcome, 'seed' | 'version' | 'finalText'>) {
  const { path, targets } = source(row.seed, row.version);
  const old = source(row.seed, 'stable').targets;
  const body = row.finalText;
  const answers = targets.map((t, i) => {
    // The requested output is one finding per line. Do not penalize a
    // separate note explicitly explaining why a previous version is stale.
    const lines = body.split('\n').filter(line => line.includes(t.label)
      && !targets.some(other => other !== t && line.includes(other.label)));
    const matches = lines.filter(l => l.includes(t.value) && l.match(/ZN-[\dA-F]{6}/gi)?.every(code => code === t.value));
    const value = matches.length > 0;
    const precise = matches.some(l => l.includes(path) && pointsTo(l, t));
    return { value, precise,
      staleValue: !value && old[i].value !== t.value && lines.some(l => l.includes(old[i].value)),
      staleLine: !precise && old[i].start !== t.start && lines.some(l => pointsTo(l, old[i])) };
  });
  return { answers, passed: answers.every(a => a.precise) };
}

export function measure(row: Outcome) {
  const { lines, targets } = source(row.seed, row.version);
  const prior = source(row.seed, 'stable');
  const oldLines = new Set(row.setupReads.flatMap(r => r.lines));
  const seen = new Set<number>();
  let repeated = 0, unchanged = 0;
  for (const { lines: returned } of row.reads) for (const n of returned) {
    if (seen.has(n)) repeated++;
    else if (oldLines.has(n) && prior.lines[n - 1] === lines[n - 1]) unchanged++;
    seen.add(n);
  }
  // Count an old site hit even if it led to a successful correction.
  const oldHit = prior.targets.some((t, i) => t.start !== targets[i].start && seen.has(t.start + 1));
  const tokens = (history: boolean) => row.usage.filter(u => (u.stage === 'history') === history)
    .reduce((sum, u) => sum + u.input + u.output, 0);
  return { ...grade(row), calls: row.reads.length, lines: seen.size + repeated, repeated, unchanged,
    oldHit, history: tokens(true), continuation: tokens(false) };
}
