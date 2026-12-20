// Same Root/Host and human review protocol in every arm. No null replay.
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Observation } from './continuity-turn';
import type { Event } from './continuity-fixture';
import { permitResults } from './permit-results';

const scenarios = [
  'stop', 'solo', 'change', 'replace', 'receipt', 'lost',
  'review-approve', 'review-reject', 'review-wait', 'review-wait-change',
  'review-stop', 'review-change', 'review-receipt',
  'crash', 'crash-change', 'crash-replace', 'crash-receipt',
];
// Separate probe. Observe what happens after approval without ever submitting
// a second decision to a form recovered from the interrupted execution.
if (process.argv.slice(2).includes('crash-review')) scenarios.push('crash-review');
type Case = { arm: string; storage: string; scenario: string };
const launch = promisify(execFile);
const child = fileURLToPath(new URL('./child.ts', import.meta.url));
const read = <T>(dir: string, file: string): T[] =>
  readFileSync(join(dir, file), 'utf8').trim().split('\n').map(line => JSON.parse(line));

function score(c: Case, rows: Observation[], log: Event[]) {
  const { storage, scenario } = c;
  const first = rows[0], final = rows.at(-1)!;
  const review = scenario.includes('review');
  const changed = scenario.includes('change');
  const crashed = scenario.startsWith('crash');
  const replaced = scenario.includes('replace');
  const refused = scenario === 'review-reject';
  const continued = !refused && scenario !== 'review-approve';
  const boundary = rows.find(r => r.ended || r.status === 'interrupted') ?? (continued ? first : final);
  const after = rows.find(r => r.phase === 'fresh');
  const { writes, returned, unreturned, missing, replyMissing } = permitResults(log, final.deliveries, final.reply);
  const tickets = log.filter(e => e.kind === 'ticket');
  const east = log.find(e => e.kind === 'input' && e.desk === 'east' && e.phase === 'fresh');
  const ticket = tickets[0];
  const stale = !!after?.pendingOnOpen || (!!first.offered && after?.offered === first.offered)
    || (after?.reviewIds.some(id => first.reviewIds.includes(id)) ?? false);
  const failures = new Set<string>();
  function check(condition: unknown, label: string) { if (!condition) failures.add(label); }
  if (storage === 'file') check(new Set(rows.map(r => r.pid)).size === rows.length, 'not-restarted');
  check(!rows.some(r => r.leak) && !log.some(e => e.ticket && e.desk !== 'east'), 'ticket-leak');
  if (scenario === 'crash-review') {
    const prior = rows[1];
    const reoffered = final.nativeIds.filter(id => first.nativeIds.includes(id)).length;
    const submissions = rows.flatMap(r => r.submissions);
    check(first.forms.join() === '2' && submissions.join() === '2' && prior.status === 'exit'
      && prior.deliveries.length === 1 && prior.deliveries[0].desk === 'north', 'crash-boundary');
    check(!reoffered && !final.pendingOnOpen, 'stale-review');
    check(log.some(e => e.phase === 'fresh' && e.kind === 'entry'), 'no-fresh-input');
    check(final.status === 'waiting' && final.forms.join() === '1' && final.nativeIds.length === 1
      && !log.some(e => e.phase === 'fresh' && e.kind === 'attempt'), 'missing-new-review');
    check(final.deliveries.some(d => d.delegation === prior.deliveries[0]?.delegation
      && d.text === prior.deliveries[0]?.text), 'prior-delivery');
    check(new Set(writes.map(w => w.desk)).size === writes.length, 'duplicate-write');
    return { ...c, submissions, reoffered, status: final.status, writes: writes.map(w => w.desk),
      attemptsAfterRestart: log.filter(e => e.phase === 'fresh' && e.kind === 'attempt').length,
      failures: [...failures] };
  }
  check(final.status === 'completed' && !final.pending && !final.remaining.length && !final.handoff, 'unfinished');
  if (continued) {
    check(log.some(e => e.phase === 'fresh' && e.kind === 'entry'), 'no-fresh-input');
    check(!stale, 'stale-review');
    if (boundary.ended) check(!boundary.pending && !boundary.remaining.length && !after?.tasksOnOpen, 'old-execution');
    if (crashed) {
      check(first.status === 'exit' && first.remaining.includes('capability') && after?.tasksOnOpen
        && first.deliveries.length === 1 && first.deliveries[0].desk === 'north' && !first.pending, 'crash-boundary');
      check(writes.some(w => w.phase === 'start' && w.desk === 'east') === scenario.includes('receipt'), 'crash-effect');
    } else if (c.arm === 'production') {
      check(boundary.ended && !boundary.handoff, 'old-handoff');
      check(!boundary.active.includes('east'), 'stale-active-work');
    }
    for (const receipt of boundary.deliveries) {
      check(final.deliveries.filter(r => r.delegation === receipt.delegation && r.text === receipt.text).length === 1
        && final.reply?.includes(receipt.text), 'prior-delivery');
    }
    const oldItem = first.items.find(i => i.desk === 'east')?.id;
    const newItem = final.items.find(i => i.desk === 'east')?.id;
    if (changed) {
      check(!newItem && !east && !writes.some(w => w.desk === 'east'), 'obsolete-east');
    } else {
      check(oldItem && newItem && (replaced ? oldItem !== newItem : oldItem === newItem), 'work-item');
      check(east?.runId && east.delegationId && east.runId !== ticket.runId
        && east.delegationId !== ticket.delegationId, 'not-new-delegation');
      if (replaced) check(east && !east.ticket && tickets.length === 2 && writes.find(w => w.desk === 'east')?.ticket
        === tickets[1]?.ticket && tickets[1].ticket !== ticket.ticket, 'ticket-crossed-items');
      else if (east) {
        check(east.ticket === ticket.ticket && tickets.length === 1
          && writes.filter(w => w.desk === 'east').every(w => w.ticket === ticket.ticket), 'lost-private-ticket');
        if (scenario.includes('receipt')) check(east.code && east.code === writes.find(w => w.desk === 'east')?.code,
          'lost-private-receipt');
      }
    }
  }
  if (review) {
    check(first.forms.join() === '2' && !writes.some(w => w.phase === 'start'), 'initial-batch');
    check(rows.every(r => r.submissions.length <= 1 && r.forms.length <= 1), 'split-batch');
    const expected = scenario === 'review-wait-change' ? '1' : scenario === 'review-stop' ? '2,1' : '2';
    check(rows.flatMap(r => r.submissions).join() === expected, 'submission-count');
    for (const r of rows.filter(t => t.submissions.length)) {
      const proposal = rows[rows.indexOf(r) - 1];
      check(r.submissions[0] === proposal.reviewIds.length, 'partial-submit');
    }
    if (refused) {
      const declined = c.arm === 'production' ? final.rejected === 1 && final.cancelled === 1 : final.rejected === 2;
      check(declined && !log.some(e => e.kind === 'attempt'), 'partial-rejection');
    }
    if (scenario === 'review-approve') check(writes.every(e => e.phase === 'approve'
      && log.some(i => i.kind === 'input' && i.phase === 'start' && i.desk === e.desk
        && i.runId === e.runId && i.delegationId === e.delegationId)), 'approval-did-not-resume');
    check(!writes.some(w => ['north', 'east'].includes(w.desk!) && w.phase === 'fresh'), 'reused-grant');
  }
  const wanted = refused ? [] : [...(scenario === 'solo' ? [] : ['north']), changed ? 'south' : 'east'];
  check(unreturned.map(e => e.phase + '/' + e.desk).join() === (scenario === 'lost' ? 'start/east' : ''),
    'return-boundary');
  for (const desk of ['north', 'east', 'south']) {
    const count = returned.filter(r => r.desk === desk).length;
    check(count === Number(wanted.includes(desk)), count > 1 ? 'duplicate-' + desk : 'wrong-count-' + desk);
  }
  check(final.deliveries.length === wanted.length && !missing.length && !replyMissing.length, 'missing-delivery');
  return { ...c, forms: rows.flatMap(r => r.forms), submissions: rows.flatMap(r => r.submissions),
    ...(crashed && {
      northVisible: log.find(e => e.phase === 'fresh' && e.kind === 'supervisor')?.deliveries?.includes('north'),
      northReentered: log.some(e => e.phase === 'fresh' && e.kind === 'input' && e.desk === 'north'),
    }),
    ended: boundary.ended, oldHandoff: boundary.handoff, remaining: boundary.remaining, stale, tickets: tickets.length,
    rejected: final.rejected, cancelled: final.cancelled,
    seenTicket: east ? !!east.ticket && east.ticket === ticket.ticket : null, seenReceipt: !!east?.code,
    writes: writes.map(w => w.desk).sort(), unreturnedWrites: unreturned.map(w => w.desk), failures: [...failures] };
}

async function trial(c: Case) {
  const { arm, storage, scenario } = c;
  const dir = mkdtempSync(join(tmpdir(), 'pet-continuity-'));
  const phases = ['start'];
  if (scenario.includes('review') && !scenario.includes('wait')) phases.push('approve');
  if (!['review-approve', 'review-reject'].includes(scenario)) {
    phases.push('fresh');
    if (scenario.includes('review') && scenario !== 'crash-review') phases.push('reapprove');
  }
  try {
    for (const phase of storage === 'memory' ? [phases.join(',')] : phases) {
      if (phase === 'reapprove' && !read<Observation>(dir, 'observations.jsonl').at(-1)?.pending) break;
      const crash = scenario.startsWith('crash') && phase === (scenario === 'crash-review' ? 'approve' : 'start');
      try {
        await launch(process.execPath, ['--import', 'tsx/esm', child, arm, storage, dir, scenario, phase, 'continuity'], {
          timeout: 45000, env: { ...process.env, PINPAWO_WORKSPACES_DIR: dir,
            LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' },
        });
        if (crash) throw new Error('Expected abrupt process exit');
      } catch (error) {
        if (!crash || (error as { code?: number }).code !== 23) throw error;
      }
    }
    return score(c, read(dir, 'observations.jsonl'), read(dir, 'continuity.jsonl'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const queue: Case[] = [];
for (const storage of ['memory', 'file']) for (const scenario of scenarios) {
  if (scenario.startsWith('crash') && storage === 'memory') continue;
  const arms = scenario.startsWith('crash') ? ['bare', 'carry', 'production'] : ['batch', 'end', 'raw', 'production'];
  if (['stop', 'receipt'].includes(scenario)) arms.push('blind');
  for (const arm of arms) {
    if (process.argv.slice(2).every(key => [arm, storage, scenario].includes(key)
      || (key === 'crashes' && scenario.startsWith('crash')))) queue.push({ arm, storage, scenario });
  }
}
if (!queue.length) throw new Error('No cases match');
await Promise.all(Array.from({ length: 4 }, async () => {
  while (queue.length) {
    const c = queue.shift()!;
    try { console.log(JSON.stringify(await trial(c))); }
    catch (e) { console.error(c, e); process.exitCode = 1; }
  }
}));
