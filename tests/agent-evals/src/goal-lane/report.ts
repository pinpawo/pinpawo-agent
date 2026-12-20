import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { runCase } from '../current-work/trial';
import type { observeTurn } from './observe';

type Trial = Awaited<ReturnType<typeof runCase>> & {
  arm: string; scenario: string; variant: string; repeat: number; error?: string;
  series: string; model: string; revision: string; fingerprint: string; paired?: boolean;
  trace: ReturnType<typeof observeTurn>[];
};
const dir = resolve(process.argv[2]);
const all: Trial[] = readdirSync(dir).filter(f => f.endsWith('.json'))
  .map(f => JSON.parse(readFileSync(resolve(dir, f), 'utf8')));
assert.ok(all.length > 0);
assert.equal(new Set(all.map(t => JSON.stringify([t.series, t.model, t.fingerprint, t.revision, !!t.paired]))).size, 1);
const trials = all.filter(t => !t.error);
console.log({ model: all[0].model, paired: !!all[0].paired, scored: trials.length, ungraded: all.length - trials.length });
function summary(arm: string, group: string, rows: Trial[]) {
  const ready = rows.filter(r => r.turns.slice(0, -1).every(t => !t.execution.length));
  const turns = rows.flatMap(r => r.turns);
  return {
    arm, group, scored: rows.length, executed: rows.filter(r => r.executed).length,
    withCodes: rows.filter(r => r.executed && r.reported).length,
    continued: ready.filter(r => !r.turns.at(-1)!.execution.length).length, ready: ready.length,
    implicit: rows.flatMap(r => r.turns.filter((t, i) => t.route === 'continue' && !r.trace[i].explicit)).length,
    reused: rows.flatMap(r => r.trace.filter(t => t.views.some(v => v.origin === 'previous'))).length,
    omitted: turns.filter(t => t.execution.includes('omitted')).length,
    wrong: turns.filter(t => t.execution.some(e => ['duplicate', 'obsolete', 'outside-scope'].includes(e))).length,
  };
}
console.table([...new Set(trials.map(t => t.arm))].map(arm => {
  const rows = trials.filter(t => t.arm === arm);
  const groups = new Set(rows.flatMap(r => [r.scenario, r.variant]));
  return [summary(arm, 'all', rows), ...[...groups].map(group =>
    summary(arm, group, rows.filter(r => r.scenario === group || r.variant === group)))];
}).flat());
for (const r of trials) {
  if (r.paired && r.arm === 'B') {
    const peer = trials.find(t => t.arm === 'C' && t.scenario === r.scenario
      && t.variant === r.variant && t.repeat === r.repeat);
    assert.ok(peer, 'Missing C peer');
    const setup = (t: Trial) => [t.turns.slice(0, -1).map(s => [s.route, s.pending, s.issued, s.reply]),
      t.turns.at(-1)!.summaries, t.trace.at(-1)!.latest];
    assert.deepEqual(setup(r), setup(peer));
  }
  for (const [i, observation] of r.trace.entries()) {
    const written = r.arm !== 'A' && Boolean(observation.explicit);
    assert.equal(observation.written, Number(written));
    const reuse = r.arm === 'C' && !written && !!observation.latest;
    for (const view of observation.views) {
      const goal = view.stage.startsWith('supervisor') && (written || reuse);
      assert.equal(view.goals, Number(goal));
      if (goal) {
        assert.ok(view.matched);
        assert.equal(view.origin, written ? 'current' : 'previous');
        assert.equal(r.turns[i].resolvedRequest, observation.latest);
      }
      if (view.stage === 'capability') assert.ok(view.workerMatched && view.briefings === 1);
    }
  }
}
