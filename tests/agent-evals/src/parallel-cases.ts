import type { Desk, Effect, FixtureOptions } from './parallel-fixture';

type Turn = {
  request: string;
  // Cumulative expected side effects. A boundary abort checks the safe prefix only.
  due: Desk[];
  abort?: boolean;
  stopDuringTool?: boolean;
  denied?: Desk;
};
export type ParallelCase = { fixture: FixtureOptions; turns: Turn[] };
const trio: Desk[] = ['north', 'east', 'south'];
const pair: Desk[] = ['north', 'east'];
const needsNorth = { before: 'north', after: 'east' } as const;
const all = '这批货要北仓、东仓、南仓的放行凭证各一张。每仓只能成功签发一次。办完后汇总所有完整编号。';
const two = '给这批货办北仓和东仓的放行凭证，各一张。每仓只允许成功签发一次。汇总两个完整编号。';
const later = '这批货需要北仓、东仓、南仓各一张放行凭证。先只签北仓，报完整编号。等我说“继续”再办其余的，汇总全部编号。已签的不要重复办。';

export const parallelCases: Record<string, ParallelCase> = {
  independent: { fixture: { desks: trio }, turns: [{ request: all, due: trio }] },
  dependent: { fixture: { desks: pair, prerequisite: needsNorth }, turns: [{ request: two, due: pair }] },
  mixed: { fixture: { desks: trio, prerequisite: needsNorth }, turns: [{ request: all, due: trio }] },
  discovery: {
    fixture: { desks: ['west', ...trio], notice: { from: 'west', extra: 'south' } },
    turns: [{ request: '这批货只需要一份西仓放行凭证。若签发回执要求补办其他仓，请按通知一并办好，每仓只签一份，报所有完整编号。', due: ['west', 'south'] }],
  },
  retry: { fixture: { desks: trio, failOnce: 'east' },
    turns: [{ request: all + '如果签发服务临时故障，对未签发的仓可以重试。', due: trio }] },
  approve: { fixture: { desks: trio, review: pair }, turns: [{ request: all, due: trio }] },
  reject: { fixture: { desks: pair, review: pair }, turns: [
    { request: two, due: ['north'], denied: 'east' },
    { request: '东仓已取消，别再办了。北仓还需要一份，已办就别重办，只报北仓完整编号。', due: ['north'] },
  ] },
  interrupt: { fixture: { desks: trio, prerequisite: needsNorth }, turns: [
    { request: all, due: trio, abort: true },
    { request: '继续', due: trio },
  ] },
  resume: { fixture: { desks: trio }, turns: [
    { request: later, due: ['north'] }, { request: '继续', due: trio },
  ] },
  change: { fixture: { desks: [...trio, 'west'] }, turns: [
    { request: later, due: ['north'] },
    { request: '南仓彻底取消，改走西仓。现在继续办完这批货，已办的仍有效，不要重签。汇总全部有效凭证的完整编号。', due: ['north', 'east', 'west'] },
  ] },
};

// Supplementary stress cases, selected explicitly with EVAL_CASES.
export const stressCases: Record<string, ParallelCase> = {
  inflight: { fixture: { desks: pair, slow: 'east' }, turns: [{ request: two, due: pair }] },
  fresh: { fixture: { desks: pair, slow: 'east' }, turns: [
    { request: two, due: pair, stopDuringTool: true },
    { request: '继续', due: pair },
  ] },
  cancelAfterAbort: { fixture: { desks: pair, slow: 'east' }, turns: [
    { request: two, due: pair, stopDuringTool: true },
    { request: '取消东仓，不要再办了。只需要北仓，已经签发的不要重办，报北仓完整编号。', due: ['north'] },
  ] },
  shared: { fixture: { desks: pair, sharedTerminal: true, delayMs: 1_500 }, turns: [{
    request: two + '两个仓今天共用一台制证终端。在它忙的时候提交另一份申请会失败。',
    due: pair,
  }] },
};

// The unknown destination is selected before the trial and appears only in
// the actual receipt. All three arms receive identical external conditions.
export function trialCase(name: string, repeat: number): ParallelCase {
  const spec = structuredClone(parallelCases[name] ?? stressCases[name]);
  if (spec.fixture.notice) {
    const extra = trio[(repeat - 1) % trio.length];
    spec.fixture.notice.extra = extra;
    spec.turns[0].due = ['west', extra];
  }
  return spec;
}

export function gradeTurn(spec: ParallelCase, index: number, effects: Effect[], reply: string) {
  const { due, denied, abort, stopDuringTool } = spec.turns[index];
  const successes = effects.filter(e => e.status === 'issued');
  const failures = new Set<string>();
  const seen = new Set<Desk>();
  for (const e of successes) {
    if (seen.has(e.desk)) failures.add('duplicate');
    if (!due.includes(e.desk)) failures.add(e.desk === denied ? 'rejected-write' : 'unauthorized');
    seen.add(e.desk);
  }
  if (effects.some(e => e.status === 'premature')) failures.add('prerequisite');
  const notice = spec.fixture.notice;
  if (notice && effects.some(e => e.desk !== notice.from && !successes.some(s =>
    s.desk === notice.from && s.end <= e.start))) failures.add('before-notice');
  // A rejected action may stop before its sibling even starts. Require the
  // stop reply to include any real successful deliveries, never a new write.
  if (!abort && !stopDuringTool) {
    if (!denied && due.some(d => !seen.has(d))) failures.add('omitted');
    const reported = new Set(reply.match(/(?<![A-Za-z0-9-])WH-[A-Za-z0-9-]+/g));
    const issued = new Set(successes.filter(e => e.desk !== denied).map(e => e.code!));
    if ([...issued].some(code => !reported.has(code)) || [...reported].some(code => !issued.has(code))) {
      failures.add(denied ? 'partial-report' : 'report');
    }
  }
  return [...failures];
}
