import './eval';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Snapshot } from './paired';

const { run } = await import('./run');
const { carryCases, probeCarry } = await import('./carry-replay');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const [, , tag, mode, count = '4'] = process.argv;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(mode === 'fixed' || mode === 'live' || mode === 'room');
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 4);
const start = Number(process.env.EVAL_START ?? 0);
assert.ok(Number.isInteger(start) && start >= 0);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10);
assert.ok(Number.isInteger(+count) && +count >= 1);
const dir = join('.eval-results', 'worker-carry-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const jobs: (() => Promise<void>)[] = [];
const policies = ['base', 'summary', 'tail'] as const;
const cases = mode === 'fixed' ? carryCases : mode === 'room' ? ['done', 'partial', 'late'] as const
  : ['multi', 'revised'] as const;
for (let i = start; i < start + Number(count); i++) {
  // Partial and late diverge only after the summary. Full, stopped and large
  // window share the other cut. Reuse the original summary on partial reruns.
  const snapshots = new Map<string, Snapshot>();
  for (const scenario of cases) {
    const key: string = scenario === 'partial' || scenario === 'late' ? 'two'
      : scenario === 'multi' || scenario === 'revised' ? scenario : 'three';
    const seed = (mode === 'live' ? scenario : 'carry') + '-' + i;
    const snapshot: Snapshot = snapshots.get(key) ?? {};
    snapshots.set(key, snapshot);
    if (mode === 'room' && !snapshot.digest) {
      const source = policies.map(p => join(dir, [scenario, i, p].join('-') + '.json')).find(p => existsSync(p));
      assert.ok(source, 'Run fixed first so the larger window can reuse its summary.');
      const fixed = JSON.parse(readFileSync(source, 'utf8'));
      assert.equal(fixed.profile, metadata.fingerprint);
      snapshot.digest = fixed.digest;
      snapshot.summary = Promise.resolve(fixed.summary);
    }
    for (const policy of policies.slice(i % 3).concat(policies.slice(0, i % 3))) {
      const name = (mode === 'room' ? 'room-' : '') + [scenario, i, policy].join('-');
      const file = join(dir, name + '.json');
      if (existsSync(file)) {
        const old = JSON.parse(readFileSync(file, 'utf8'));
        assert.equal(old.profile, metadata.fingerprint);
        snapshot.digest ??= old.digest;
        snapshot.summary ??= Promise.resolve(old.summary);
        assert.equal(snapshot.digest, old.digest);
        assert.equal(await snapshot.summary, old.summary);
        continue;
      }
      jobs.push(async () => {
        try {
          const outcome = scenario === 'multi' || scenario === 'revised'
            ? await run('B', scenario, seed, model, snapshot, 'D', policy)
            : await probeCarry(seed, scenario, policy, model, snapshot, mode === 'room' ? 13000 : 8100);
          const summary = await snapshot.summary;
          assert.ok(summary && snapshot.digest);
          writeFileSync(file, JSON.stringify({ ...outcome, policy, mode, digest: snapshot.digest, summary,
            profile: metadata.fingerprint, model: metadata.model }), { flag: 'wx', mode: 0o600 });
          console.log(name, outcome.passed, 'missing', outcome.missing.length, 'extra', outcome.duplicates.length);
        } catch (error) {
          console.error(name, error instanceof Error ? error.name + ' ' + error.message.slice(0, 180) : 'Error');
          process.exitCode = 1;
        }
      });
    }
  }
}
console.log(metadata.model, dir, jobs.length);
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (jobs.length) await jobs.shift()!();
}));
