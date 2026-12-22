import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { AIMessage } from '@langchain/core/messages';
import { arms, events, loadCrossing, measure, samples, scenarios, variation } from './worker-crossing';
import { restore } from './worker-view-replay';

const [, , tag, repeats = '10'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0);
const source = process.env.VIEW_TRACES ?? '.eval-results/worker-continuity-live-b';
const dir = join('.eval-results', 'worker-crossing-' + tag);
const ids = new Set<string>();

// Recount all scheduled calls, failing on holes or mismatches rather than silently
// pooling partial arms. No provider configuration or network access is required.
const rows = samples.flatMap(seed => {
  const cut = loadCrossing(source, seed);
  console.log(seed, 'decision', cut.decision, 'earlier pages', cut.prefixPages, 'original reads', cut.originalReads);
  return scenarios.flatMap(scenario => {
    const { task, change, update } = variation(seed, scenario);
    const length = scenario === 'unchanged' ? 2 * +repeats : +repeats;
    return arms.flatMap(arm => Array.from({ length }, (_, i) => {
      const key = [i, seed, scenario, arm].join('-');
      const meta = JSON.parse(readFileSync(join(dir, key + '.json'), 'utf8'));
      assert.ok(meta.model === cut.model && meta.profile === cut.profile);
      assert.ok(meta.i === i && meta.arm === arm && meta.seed === seed && meta.scenario === scenario);
      const log = events(dir, meta.trace);
      const starts = log.filter(r => r.event === 'model.start');
      const ends = log.filter(r => r.event === 'model.end');
      assert.ok(starts.length === 1 && ends.length === 1 && starts[0].id === ends[0].id);
      assert.ok(!ids.has(ends[0].id) && !log.some(r => r.event.startsWith('tool.')));
      ids.add(ends[0].id);
      assert.ok(isDeepStrictEqual(starts[0].messages, [...cut.views[arm], ...update]), key);
      assert.ok(ends[0].responses?.length === 1);
      const answer = restore(ends[0].responses[0]);
      assert.ok(AIMessage.isInstance(answer));
      const result = measure(answer, task.cursors, cut.prefixPages, change);
      assert.ok(isDeepStrictEqual(meta.result, result), key);
      return { seed, scenario, arm, tokens: ends[0].usage?.inputTokens, ...result };
    }));
  });
});

function summarize(group: typeof rows) {
  const old = group.flatMap(r => r.old);
  const recent = group.flatMap(r => r.recent);
  return {
    n: group.length, input: Math.round(group.reduce((n, r) => n + (r.tokens ?? 0), 0) / group.length),
    earlier: group.filter(r => r.old.length).length, earlierPages: old.length,
    recent: group.filter(r => r.recent.length).length, recentPages: recent.length,
    extra: group.filter(r => r.old.length + r.recent.length).length,
    first: group.filter(r => r.old.includes(1)).length, sixth: group.filter(r => r.old.includes(6)).length,
    cargo: group.filter(r => r.old.includes(1) || r.old.includes(6)).length,
    writes: group.filter(r => r.writes).length, invalid: group.filter(r => r.invalid).length,
    target: group.filter(r => r.target).length, stale: group.filter(r => r.stale).length,
    fresh: group.filter(r => r.fresh).length, replies: group.filter(r => r.decision === 'reply').length,
  };
}
console.table(scenarios.flatMap(scenario => arms.map(arm => ({
  scenario, arm, ...summarize(rows.filter(r => r.scenario === scenario && r.arm === arm)),
}))));
console.table(samples.flatMap(seed => arms.map(arm => ({
  seed, arm, ...summarize(rows.filter(r => r.seed === seed && r.scenario === 'unchanged' && r.arm === arm)),
}))));
