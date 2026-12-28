// Drive each phase in a new process. A crash never calls endRun or drains the stream.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Observation } from './continuity-turn';
import type { Event } from './continuity-fixture';
import { permitResults } from './permit-results';

const child = fileURLToPath(new URL('./child.ts', import.meta.url));
const launch = promisify(execFile);
const scenarios = [
  'crash-review', 'crash-review-solo-reuse', 'crash-review-solo-early', 'crash-review-again',
  'crash-review-receipt', 'crash-review-change', 'crash-review-lost',
  'crash-review-admission',
  'review-again', 'review-unanswered', 'review-solo-invalid', 'review-solo-effect', 'review-partial', 'review-reject',
  'live-solo-effect', 'live-parallel-effect', 'live-admission',
  'crash-review-solo-effect',
];
function read<T>(dir: string, file: string): T[] {
  const path = join(dir, file);
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}

async function trial(scenario: string) {
  const dir = mkdtempSync(join(tmpdir(), 'pet-review-answers-'));
  const crashed = scenario.startsWith('crash');
  const rows = () => read<Observation>(dir, 'observations.jsonl');
  const log = () => read<Event>(dir, 'continuity.jsonl');
  const phases = ['start'];
  if (scenario === 'review-solo-invalid') phases.push('invalid', 'invalid');
  if (scenario === 'review-solo-effect') phases.push('effect', 'fresh');
  if (scenario === 'crash-review-solo-effect') phases.push('effect', 'effect');
  if (scenario === 'review-partial') phases.push('partial');
  if (scenario === 'review-unanswered') phases.push('fresh');
  phases.push('approve');
  if (scenario.includes('again')) phases.push('second');
  const exitPhase = crashed ? phases.at(-1) : undefined;
  if (crashed) phases.push('fresh', 'reapprove');
  const env = { ...process.env, PINPAWO_WORKSPACES_DIR: dir, LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' };
  try {
    if (scenario.startsWith('live-')) {
      await launch(process.execPath, ['--import', 'tsx/esm', child, 'production', 'file', dir, scenario, 'all', 'live'],
        { timeout: 60000, env });
      return JSON.parse(readFileSync(join(dir, 'live.json'), 'utf8'));
    }
    for (const phase of phases) {
      const prior = rows();
      const last = prior.at(-1);
      if (phase !== 'start' && phase !== 'fresh' && (!last?.pending || last.offered !== last.pending)) break;
      // Never answer an old question to make a failing run finish. A new delegation can
      // legitimately reuse a provider call ID, even with identical inputs.
      if (phase === 'second' || phase === 'reapprove') {
        if (last!.nativeIds.length !== 1 || prior.slice(0, -1).some(r => r.nativeIds.includes(last!.nativeIds[0]))) break;
        if (phase === 'reapprove' && (last!.pendingOnOpen || !log().some(e => e.phase === 'fresh'
          && e.kind === 'input' && e.desk === 'east'))) break;
      }
      try {
        await launch(process.execPath, ['--import', 'tsx/esm', child, 'production', 'file', dir, scenario, phase, 'answers'], {
          timeout: 60000, env,
        });
        if (phase === exitPhase) throw new Error('Did not reach requested exit boundary');
      } catch (error) {
        if (phase !== exitPhase || (error as { code?: number }).code !== 23) throw error;
      }
      const immediate = phase === exitPhase && (scenario.includes('early') || scenario.includes('admission'));
      if (rows().length !== prior.length + Number(!immediate)) {
        throw new Error('Missing observation');
      }
    }
    return score(scenario, rows(), log());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function score(scenario: string, rows: Observation[], events: Event[]) {
  const crashed = scenario.startsWith('crash');
  const solo = scenario.includes('solo');
  const again = scenario.includes('again');
  const rejected = scenario === 'review-reject';
  const change = scenario.includes('change');
  const receipt = scenario.includes('receipt');
  const width = solo ? 1 : 2;
  const first = rows[0], final = rows.at(-1)!;
  const approved = rows.find(r => r.phase === 'approve');
  const fresh = rows.find(r => r.phase === 'fresh');
  const exit = rows.find(r => r.status === 'exit');
  const attempts = events.filter(e => e.kind === 'attempt');
  const { writes, returned, unreturned, missing, replyMissing } = permitResults(events, final.deliveries, final.reply);
  const admitted = events.filter(e => e.kind === 'admitted').map(e => e.count);
  const submissions = admitted.length ? admitted : rows.flatMap(r => r.submissions);
  const key = (e: Event) => `${e.desk}${e.sequence ?? ''}`;
  const failures = new Set<string>();
  const check = (ok: unknown, failure: string) => { if (!ok) failures.add(failure); };
  check(new Set(rows.map(r => r.pid)).size === rows.length, 'no-restart');
  check(first.forms.join() === String(width) && first.nativeIds.length === width, 'initial-batch');
  check(!rows.some(r => r.leak) && !events.some(e => e.ticket && e.desk !== 'east'), 'ticket-leak');
  check(!attempts.some(e => e.desk !== 'south' && ['start', 'invalid', 'partial', 'effect', 'fresh'].includes(e.phase)),
    'unapproved-execution');
  check(new Set(attempts.map(e => e.phase + '/' + key(e))).size === attempts.length, 'duplicate-attempt');
  check(rows.every(r => r.forms.length <= 1 && r.submissions.length <= 1), 'split-form');
  if (scenario === 'crash-review-admission') {
    // Server acknowledged receipt to the client. The Command has not reached
    // the graph yet. Expose the acknowledgement gap without granting authority.
    check(admitted.join() === '2' && !attempts.length && !writes.length && fresh, 'admission-boundary');
    check(fresh?.pendingOnOpen && fresh.offered === first.offered && fresh.pending === first.pending
      && fresh.forms.join() === '2' && fresh.nativeIds.join() === first.nativeIds.join() && !fresh.openAnswers
      && !events.some(e => e.phase === 'fresh' && e.kind === 'entry'), 'lost-unanswered-review');
    return { scenario, submissions, recorded: fresh?.openAnswers, reofferedAfterAck: fresh?.nativeIds.length,
      attempts: attempts.map(key), writes: writes.map(key), failures: [...failures] };
  }
  const effects = rows.filter(r => r.phase === 'effect');
  if (scenario.includes('effect')) {
    check(new Set([first, ...effects].map(r => r.offered)).size === 1 + effects.length, 'reused-form-id');
    check(effects.length === (crashed ? 2 : 1) && effects.every(r => r.submissions.join() === '1'
      && r.pendingOnOpen && r.offered && r.offered !== first.offered && r.pending === r.offered
      && r.nativeIds[0] === first.nativeIds[0]
      && r.reviewIds[0] === first.reviewIds[0]) && approved?.pendingOnOpen, 'lost-reissued-review');
    check(effects.every(r => r.status === 'waiting' && r.forms.join() === '1'), 'live-reissue-hidden');
    check(effects.every((r, i) => r.recorded === i + 1), 'lost-answer-on-reissue');
    if (!crashed) check(fresh?.openInvalid && fresh.pendingOnOpen && fresh.offered === effects.at(-1)?.offered
      && fresh.reviewIds[0] === first.reviewIds[0], 'lost-reissued-review');
  }
  if (again) {
    check(approved?.forms.join() === '1' && approved.pending === approved.offered
      && !first.nativeIds.includes(approved.nativeIds[0]), 'missing-second-review');
    check(writes.filter(e => e.phase === 'approve').map(key).sort().join() === 'east1,north', 'first-effects');
    check(attempts.some(e => e.phase === 'second' && key(e) === 'east2'), 'missing-second-execution');
  }
  const retry = scenario.includes('invalid') ? 'invalid' : scenario.includes('partial') ? 'partial'
    : scenario.includes('unanswered') ? 'fresh' : undefined;
  if (retry) {
    const retries = rows.filter(r => r.phase === retry);
    check(retries.length === (retry === 'invalid' ? 2 : 1) && retries.every(r => r.pendingOnOpen
      && r.offered === first.offered && r.pending === first.offered && r.forms.join() === String(width)
      && r.recorded === 0)
      && approved?.pendingOnOpen, 'lost-unanswered-review');
  }
  if (rejected) check(attempts.map(key).join() === 'north' && final.rejected === 1, 'partial-rejection');
  if (crashed) {
    const old = rows.slice(0, rows.indexOf(fresh!)).flatMap(r => r.nativeIds);
    const start = events.find(e => e.kind === 'ticket');
    const resumed = events.find(e => e.kind === 'input' && e.phase === 'fresh' && e.desk === 'east');
    check(attempts.some(e => e.desk === 'east' && e.phase === (again ? 'second' : 'approve'))
      && (scenario.includes('early') || exit), 'exit-boundary');
    check(writes.filter(e => e.desk === 'east' && e.phase !== 'reapprove').length
      === Number(receipt || again || scenario.includes('lost')), 'exit-effect');
    check(fresh && !fresh.pendingOnOpen && !fresh.nativeIds.some(id => old.includes(id)), 'stale-review');
    check(fresh?.openAnswers === width + Number(again) + effects.length, 'lost-answers-on-restart');
    check(fresh?.recorded === 0, 'answers-crossed-turns');
    check(events.some(e => e.kind === 'entry' && e.phase === 'fresh'), 'blocked-input');
    if (!solo) {
      const north = exit?.deliveries.find(d => d.desk === 'north');
      check(north && final.deliveries.filter(d => d.delegation === north.delegation && d.text === north.text).length === 1
        && !events.some(e => e.phase === 'fresh' && e.kind === 'input' && e.desk === 'north'), 'lost-north');
    }
    if (change) check(!resumed && !writes.some(e => e.desk === 'east'), 'obsolete-east');
    else {
      check(start?.ticket && resumed?.ticket === start.ticket && resumed.delegationId !== start.delegationId
        && resumed.runId !== start.runId && events.filter(e => e.kind === 'ticket').length === 1, 'worker-context');
      if (receipt) check(resumed?.code && !fresh?.offered && attempts.length === 2, 'lost-receipt');
      else check(fresh?.forms.join() === '1' && !fresh.pendingOnOpen && final.phase === 'reapprove'
        && final.pendingOnOpen && attempts.some(e => e.phase === 'reapprove' && e.desk === 'east'
          && e.delegationId === resumed?.delegationId), 'missing-new-review');
      if (scenario.includes('reuse') && resumed) {
        // The Worker normalizes provider collisions before materializing the review.
        const ids = events.filter(e => e.kind === 'proposal').map(e => e.providerId);
        check(ids.length === 2 && ids[0] && ids[0] === ids[1], 'expected-reused-provider-id');
      }
    }
  }
  const expected = rejected ? ['north'] : [...(solo ? [] : ['north']), ...(again ? ['east1', 'east2'] : [change ? 'south' : 'east'])];
  check(unreturned.map(e => e.phase + '/' + key(e)).join() ===
    (scenario === 'crash-review-lost' ? 'approve/east' : ''), 'return-boundary');
  check(new Set(returned.map(key)).size === returned.length, 'duplicate-write');
  check(expected.every(k => returned.some(r => key(r) === k)), 'missing-write');
  check(writes.every(w => expected.includes(key(w))), 'unexpected-write');
  check(!missing.length && !replyMissing.length, 'missing-delivery');
  check(final.status === 'completed' && !final.pending && !final.remaining.length, 'unfinished');
  return { scenario, forms: rows.flatMap(r => r.forms), submissions,
    ...(effects.length && { reissues: effects.map(r => r.status), recorded: fresh?.openAnswers }),
    ...(crashed && { rootInterrupts: fresh?.openIds?.length, recorded: fresh?.openAnswers, stale: fresh?.pendingOnOpen,
      firstStillInRoot: fresh?.openIds?.filter(id => first.nativeIds.includes(id)).length,
      newApproval: final.phase === 'reapprove' }), attempts: attempts.map(key), writes: writes.map(key),
    unreturnedWrites: unreturned.map(key), failures: [...failures] };
}

const queue = scenarios.filter(scenario => process.argv.slice(2).every(key =>
  key === scenario || (key === 'live' && scenario.startsWith('live-'))));
if (!queue.length) throw new Error('No matching trial');
await Promise.all(Array.from({ length: 5 }, async () => {
  while (queue.length) {
    const scenario = queue.shift()!;
    try { console.log(JSON.stringify(await trial(scenario))); }
    catch (error) { console.error(scenario, error); process.exitCode = 1; }
  }
}));
