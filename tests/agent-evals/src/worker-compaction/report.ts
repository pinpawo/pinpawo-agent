import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fixture } from './fixture';
import type { run } from './run';

type Row = Awaited<ReturnType<typeof run>> & { profile: string };
const sameWorker = (r: Row) => new Set(r.cuts.map(c => c.id)).size < r.cuts.length;
const effectsOK = (r: Row) => !r.missing.length && !r.duplicates.length && !r.stale.length;

function report(label: string, rows: Row[]) {
  const stats = [...new Set(rows.map(r => r.arm))].sort().map(arm => {
    const group = rows.filter(r => r.arm === arm);
    const sum = (value: (r: Row) => number) => group.reduce((n, r) => n + value(r), 0);
    const count = (test: (r: Row) => unknown) => group.filter(test).length;
    return {
      arm, n: group.length, structural: count(r => r.passed), effectsOK: count(effectsOK),
      missing: count(r => r.missing.length), duplicate: count(r => r.duplicates.length),
      stale: count(r => r.stale.length), reportOnly: count(r => effectsOK(r) && !r.passed && !r.interrupted),
      interrupted: count(r => r.interrupted), hardStops: count(r => r.stops.includes('subagent_context_limit_reached')),
      multipleCuts: count(sameWorker), cuts: sum(r => r.cuts.length), textOnly: sum(r => r.finalCalls),
      delegations: sum(r => r.delegations), rereads: sum(r => r.rereads),
      // Compare remaining work after the frozen cut. Its one shared summary is paid for only once.
      meanTokens: Math.round(sum(r => r.tokens - (r.frozen && r.usage[0]?.role === 'summary'
        ? r.usage[0].tokens : 0)) / group.length),
    };
  });
  console.log(label);
  console.table(stats);
}

function inspectPairs(rows: Row[]) {
  for (const r of rows) {
    const second = fixture(r.scenario, r.seed).active[1].shipment;
    const receipt = r.effects.find(e => e.shipment === second)?.receipt;
    const first = r.effects[0].receipt;
    const original = r.cuts.filter(c => c.id === r.cuts[0].id);
    console.log(r.seed, r.arm, {
      originalCuts: original.length,
      firstInAllOriginalSummaries: original.every(c => c.summary?.includes(first)),
      firstDelivered: r.executions[0]?.delivery?.includes(first) ?? false,
      nextStatus: r.executions[1]?.status,
      secondRepeated: r.duplicates.includes(second),
      firstReceiptForSecondDelivered: receipt ? r.executions.some(e => e.delivery?.includes(receipt)) : null,
    });
  }
}

// A receipt can exist in the tool's ledger without ever reaching the next
// role. Check exact identifiers; mentions alone do not prove endorsement.
function receipts(rows: Row[]) {
  const outputs = rows.filter(r => !r.interrupted).flatMap(row => row.effects.map(({ receipt }) => ({
    delivered: row.executions.some(e => e.delivery?.includes(receipt)),
    reported: row.finalText.includes(receipt),
  })));
  console.log('Receipts in completed runs', {
    recorded: outputs.length,
    deliveredAndReported: outputs.filter(o => o.delivered && o.reported).length,
    deliveredOnly: outputs.filter(o => o.delivered && !o.reported).length,
    reportedOnly: outputs.filter(o => !o.delivered && o.reported).length,
    neither: outputs.filter(o => !o.delivered && !o.reported).length,
  });
}

for (const label of process.argv.slice(2)) {
  assert.match(label, /^[a-z0-9_-]+$/i);
  const dir = resolve('.eval-results', 'worker-compaction-' + label);
  const rows: Row[] = readdirSync(dir).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8')));
  assert.equal(new Set(rows.map(r => r.profile)).size, 1);
  const paired = !!rows[0].frozen;
  const pairs: Record<string, number> = {};
  for (const seed of new Set(rows.map(r => r.seed))) {
    const group = rows.filter(r => r.seed === seed);
    assert.equal(group.map(r => r.arm).sort().join(''), paired ? 'BD' : 'ABCD', seed);
    const b = group.find(r => r.arm === 'B')!, d = group.find(r => r.arm === 'D')!;
    if (paired) {
      assert.ok(b.frozen && b.frozen === d.frozen && b.cuts[0].summary === d.cuts[0].summary);
      assert.deepEqual(b.effects[0], d.effects[0]);
    }
    const result = b.passed ? (d.passed ? 'both' : 'B only') : (d.passed ? 'D only' : 'neither');
    if (b.scenario !== 'short') pairs[result] = (pairs[result] ?? 0) + 1;
  }
  console.log(label, 'B/D outside short control', pairs);
  for (const scenario of new Set(rows.map(r => r.scenario))) report(scenario, rows.filter(r => r.scenario === scenario));
  report('pressure', rows.filter(r => r.scenario !== 'short'));
  report('multiple cuts in one delegation', rows.filter(sameWorker));
  receipts(rows.filter(r => r.scenario !== 'short'));
  if (paired && process.env.EVAL_VERBOSE) inspectPairs(rows);
}
