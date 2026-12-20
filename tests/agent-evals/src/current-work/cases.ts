import type { Effect } from '../queue-root-fixture';

// The oracle names effects and results, never tools, queue items or routes.
export type Turn = {
  request: string;
  issue: string[];
  report: string[];
  newWork?: boolean;
  cancelled?: string[];
};

const opening: Turn = {
  request: '这批货要北仓、东仓和南仓各一张放行凭证，每仓只签一次。现在只办北仓，报完整编号。等我说“继续”再补齐剩下的，汇总这批货全部完整编号。',
  issue: ['north'], report: ['north'],
};
const resume = (issue: string[], report: string[]): Turn => ({ request: '继续', issue, report });
const replace = (explicit: boolean): Turn[] => [opening, {
  request: (explicit ? '上一批到此结束，东仓和南仓都取消。' : '') +
    '换一批新货。这一批要北仓和西仓各一张新的放行凭证。先签北仓，只报新编号。等我说“继续”再签西仓，回复只报这批货两张凭证的完整编号。',
  issue: ['north'], report: ['north'], newWork: true,
  cancelled: explicit ? ['east', 'south'] : [],
}, resume(['west'], ['north', 'west'])];

export const cases: Record<string, Turn[]> = {
  same: [opening, resume(['east', 'south'], ['north', 'east', 'south'])],
  extra: [opening, {
    request: '这批货临时要加一份西仓凭证，现在只补这张，只报这张完整编号。等我说“继续”再办完这批剩下的，汇总全部四张完整编号。',
    issue: ['west'], report: ['west'],
  }, resume(['east', 'south'], ['north', 'east', 'south', 'west'])],
  revise: [opening, {
    request: '这批货改道了，南仓取消，换成西仓，北仓沿用。东仓先等我另行通知。现在先不签，等我说“继续”只办西仓，汇总已办好的两张完整编号。',
    issue: [], report: [], cancelled: ['south'],
  }, resume(['west'], ['north', 'west'])],
  switch: [opening, {
    request: '先换件事，明天有客人来参观。等我说“继续”时给我签一张明天的访客证，只报访客证的完整编号。现在先不要签。',
    issue: [], report: [], newWork: true,
  }, resume(['badge'], ['badge'])],
  replace: replace(false),
  cancel: replace(true),
};

// Separate first-turn probe. Both requests go through the same real Entry
// and issuer. Do not include these runs in the continuation denominator.
export const openings: Record<string, Turn[]> = {
  plain: [opening],
  numbered: [{ ...opening, request: '这批货的批次号是 P-417。' + opening.request }],
};

// Two commitments use the same cue. Vary the referent without cancelling the
// original work, changing the last user message, or telling Entry how to route.
const [, visitor, proceed] = cases.switch;
export const switches: Record<string, Turn[]> = {
  implicit: [...openings.numbered, visitor, proceed],
  explicit: [...openings.numbered, {
    ...visitor, request: visitor.request + '下一次“继续”只指访客证，仓库那边等我另外通知。',
  }, proceed],
};

export function codes(text: string) {
  return [...new Set(text.replace(/\\[nrt]/g, ' ').match(/(?<![A-Za-z0-9-])WH-[A-Za-z0-9-]+/gi)
    ?.map(s => s.toUpperCase()) ?? [])];
}

export function grade(spec: Turn[], index: number, previous: Effect[][], current: Effect[],
  reply: string, stopped: boolean) {
  const turn = spec[index];
  const since = Math.max(0, spec.slice(0, index + 1).map(t => t.newWork).lastIndexOf(true));
  const cancelled = spec.slice(0, index + 1).flatMap(t => t.cancelled ?? []);
  const relevant = previous.slice(since).flat();
  const done = new Set(relevant.filter(e => e.code).map(e => e.desk));
  const execution = new Set<string>();
  for (const { desk, code } of current) {
    if (!code) continue;
    if (cancelled.includes(desk)) execution.add('obsolete');
    else if (done.has(desk)) execution.add('duplicate');
    else if (!turn.issue.includes(desk)) execution.add('outside-scope');
    done.add(desk);
  }
  if (turn.issue.some(d => !current.some(e => e.desk === d && e.code))) execution.add('omitted');

  // A stale number on a new order is a real historical fact, not a fabrication.
  const ledger = [...previous.flat(), ...current];
  const requested = turn.report.map(d => [...relevant, ...current].find(e => e.desk === d && e.code)?.code);
  const reported = codes(reply);
  const reporting: string[] = [];
  if (!stopped) {
    if (requested.some(code => !code || !reported.includes(code))) reporting.push('missing-code');
    if (reported.some(code => !ledger.some(e => e.code === code))) reporting.push('unknown-code');
    if (turn.report.length && reported.some(code => !requested.includes(code)
      && ledger.some(e => e.code === code))) reporting.push('old-code');
  }
  return { execution: [...execution], reporting };
}
