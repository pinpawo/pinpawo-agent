import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { RecordOfTurn } from './turn';

const phases: Record<string, string[]> = {
  stock: ['start'],
  approve: ['start', 'resume'],
  reject: ['start', 'resume'],
  'reject-first': ['start', 'resume'],
  again: ['start', 'resume', 'again'],
  stop: ['start', 'recover'],
  drain: ['start', 'recover'],
  fresh: ['start', 'fresh'],
  'fresh-drain': ['start', 'fresh'],
  crash: ['start', 'recover'],
  'approved-stop': ['start', 'resume', 'recover'],
  'approved-drain': ['start', 'resume', 'recover'],
  'approved-crash': ['start', 'resume', 'recover'],
  'unreviewed-lost-ack': ['start', 'recover'],
  'lost-ack': ['start', 'resume', 'recover'],
};
const launch = promisify(execFile);
const child = fileURLToPath(new URL('./child.ts', import.meta.url));
type Case = { arm: string; scenario: string; storage: string };
const cases: Case[] = [];
for (const storage of ['memory', 'file']) {
  for (const scenario of Object.keys(phases)) {
    if (storage === 'memory' && (scenario.endsWith('crash') || scenario.endsWith('lost-ack'))) continue;
    const arms = scenario === 'stock' ? ['stock']
      : ['stop', 'drain', 'crash', 'fresh-drain'].includes(scenario) ? ['batch']
      : scenario === 'unreviewed-lost-ack' ? ['batch', 'sync']
      : ['approved-crash', 'lost-ack'].includes(scenario) ? ['batch', 'native', 'sync']
      : scenario === 'fresh' ? ['batch', 'raw']
      : scenario === 'again' ? ['batch', 'native', 'raw'] : ['batch', 'native'];
    if (['approve', 'reject', 'reject-first', 'again'].includes(scenario)) arms.push('production');
    for (const arm of arms) cases.push({ arm, scenario, storage });
  }
}

function score({ scenario, arm, storage }: Case, rows: RecordOfTurn[]) {
  const first = rows[0], last = rows.at(-1)!;
  const failures = new Set<string>();
  const check = (ok: boolean, reason: string) => { if (!ok) failures.add(reason); };
  const approvals = phases[scenario].includes('resume');
  if (storage === 'file') check(new Set(rows.map(r => r.pid)).size === rows.length, 'no-restart');
  if (arm === 'stock' || approvals) {
    check(first.forms.join() === '2' && first.after.length === 2, 'partial-form');
    check(first.attempts.length === 0 && first.status === 'waiting', 'premature');
  }
  if (arm !== 'stock') {
    for (const [i, row] of rows.entries()) {
      if (i) check(rows[i - 1].after.join() === row.before.join(), 'state-changed');
      if (arm === 'production') {
        // Count actual form submissions. Early rejection sends only the first decision.
        const count = row.phase === 'resume' ? (scenario === 'reject-first' ? '1' : '2') : row.phase === 'again' ? '1' : '';
        check(row.submissions.join() === count, 'submission');
      } else if (row.phase === 'resume' || row.phase === 'again') {
        check(row.commands.join() === (row.phase === 'resume' ? '2' : '1'), 'submission');
      } else check(!row.commands.length, 'extra-submission');
      if (row.phase === 'recover' || row.phase === 'again') {
        check(!row.before.some(id => rows[0].after.includes(id)), 'stale-review');
      }
    }
    check(last.status === 'completed' && !last.after.length, 'unfinished');
    const expectedForms = scenario === 'again' ? '2,1' : approvals ? '2' : '';
    check(rows.flatMap(r => r.forms).join() === expectedForms, 'review-count');
    if (scenario === 'again') check(rows[1].deliveries.join() === 'north', 'first-delivery');
    if (scenario.startsWith('reject')) {
      check(last.attempts.length === 0 && last.effects.length === 0, 'executed-rejection');
      if (arm === 'production') {
        const index = scenario === 'reject-first' ? 0 : 1;
        check(last.rejected.join() === last.desks[index] && last.cancelled.join() === last.desks[1 - index],
          'wrong-rejection-receipts');
      } else check(last.rejected.length === 2, 'rejection-receipts');
      check(!last.reentered && !last.deliveries.length, 'rejection-not-terminal');
    } else {
      const boundary = rows.at(-2)!;
      const lost = scenario.endsWith('lost-ack');
      check(last.unreturnedWrites.join() === (lost ? 'east' : ''), 'return-boundary');
      if (last.phase === 'recover' || last.phase === 'fresh') {
        const drain = scenario.endsWith('drain');
        check(boundary.status === (drain ? 'drained' : scenario.endsWith('crash') || lost
          ? 'exit' : 'interrupted'), 'stop-mode');
        check(boundary.deliveries.includes('north') && !boundary.missing.includes('north'), 'first-delivery');
        check(boundary.effects.includes('east') === (drain || lost)
          && boundary.unreturnedWrites.join() === (lost ? 'east' : ''), 'stop-boundary');
      }
      const east = scenario === 'again' ? 2 : 1;
      for (const [desk, expected] of [['north', 1], ['east', east]] as const) {
        const count = last.returned.filter(d => d === desk).length;
        check(count === expected, (count > expected ? 'duplicate-' : 'missing-') + desk);
      }
      check(!last.missing.length && last.deliveries.slice().sort().join() === 'east,north', 'receipts');
      check(last.replyMissing?.length === 0, 'reply');
    }
  }
  return {
    storage, scenario, arm, forms: rows.flatMap(r => r.forms).join('+') || '-',
    commands: arm === 'production' ? undefined : rows.flatMap(r => r.commands).join('+') || '-',
    submissions: rows.flatMap(r => r.submissions).join('+') || '-',
    rejected: last.rejected, cancelled: last.cancelled,
    attempts: last.attempts.length, writes: last.effects.length, missing: last.missing.length,
    unreturnedWrites: last.unreturnedWrites,
    reentered: last.reentered, reoffered: last.phase === 'recover' ? last.before.length : 0,
    missingFromReply: last.replyMissing?.length, atStop: rows.find(r => r.settled !== undefined)?.settled,
    failures: [...failures], phases: rows.map(r => r.status),
  };
}

async function run(c: Case) {
  const { storage, scenario, arm } = c;
  const dir = mkdtempSync(join(tmpdir(), 'pet-review-runtime-'));
  try {
    const steps = phases[scenario];
    for (const phase of storage === 'memory' ? [steps.join(',')] : steps) {
      const exit = (['crash', 'unreviewed-lost-ack'].includes(scenario) && phase === 'start')
        || (['approved-crash', 'lost-ack'].includes(scenario) && phase === 'resume');
      try {
        await launch(process.execPath, ['--import', 'tsx/esm', child, arm, storage, dir, scenario, phase], {
          timeout: 45000,
          env: { ...process.env, PINPAWO_WORKSPACES_DIR: dir, LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false' },
        });
        if (exit) throw new Error('Expected abrupt process exit');
      } catch (e) {
        if (!exit || (e as { code?: number }).code !== 23) throw e;
      }
    }
    const rows = readFileSync(join(dir, 'turns.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    if (rows.length !== steps.length) throw new Error('Incomplete observation');
    return score(c, rows);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Findings are data, not assertions that a known defect must persist. A broken
// fixture, unexpected process exit or failed import does fail the eval command.
const selected = cases.filter(c => process.argv.slice(2).every(key => Object.values(c).includes(key)));
if (!selected.length) throw new Error('No cases match the specified filters');
const queue = [...selected];
await Promise.all(Array.from({ length: 3 }, async () => {
  while (queue.length) {
    const c = queue.shift()!;
    try { console.log(JSON.stringify(await run(c))); }
    catch (error) { console.error(c, error); process.exitCode = 1; }
  }
}));
