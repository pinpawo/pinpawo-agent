import './recheck-hooks';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Arm } from './budget';
import type { RecheckCase } from './recheck-fixture';
import type { DeliveryCase } from './delivery-fixture';
import type { Policy } from './recheck-prompts';
import type { StageCase } from './stage';
const args = process.argv.slice(2);
const recheck = args[0] === '--recheck';
const delivery = args[0] === '--delivery';
const live = args[0] === '--recheck-live';
if (recheck || live || delivery) args.shift();
const { runStage, scenarios, settings, strategies } = await import('./stage');
const comparison = recheck || delivery ? await import('./recheck') : undefined;
const cases = delivery ? (await import('./delivery-fixture')).deliveryCases
  : recheck ? (await import('./recheck-fixture')).cases : scenarios;
const policy = await import('./recheck-prompts');
const production = args[0] === '--production';
if (production) {
  assert.ok(recheck || live, '--production requires --recheck or --recheck-live');
  args.shift();
}
const pair: Partial<Record<Arm, Policy>> | undefined = production ? policy.productionArms : undefined;
const arms = Object.keys(pair ?? strategies) as Arm[];
const prompts = production ? policy.productionPrompts : policy.prompts;
const variants = delivery ? ['delivery', policy.productionPrompts.D,
  ...['fixture', 'recheck-fixture', 'delivery-fixture'].map(name =>
    createHash('sha256').update(readFileSync(new URL('./' + name + '.ts', import.meta.url))).digest('hex'))]
  : recheck || live ? [prompts, ...(live ? ['live'] : [])] : [];
const { traceSample } = await import('./trace');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const [tag, count = '5', ...requested] = args;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 8);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+count) && +count >= 1 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
for (const value of requested) assert.ok(cases.some(s => s === value));
const dir = join('.eval-results', (delivery ? 'worker-delivery-' : recheck ? 'worker-recheck-' : 'worker-stage-') + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const traces = join(dir, 'traces');
const existing = comparison && existsSync(traces) ? readdirSync(traces) : [];
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const jobs: (() => Promise<void>)[] = [];
for (let i = 0; i < +count; i++) for (const [j, scenario] of cases.entries()) {
  if (requested.length && !requested.includes(scenario)) continue;
  const offset = (i + j) % arms.length;
  for (const arm of [...arms.slice(offset), ...arms.slice(0, offset)]) {
    const key = [i, arm, scenario].join('-');
    const file = join(dir, key + '.json');
    const config = createHash('sha256').update(JSON.stringify([key, settings, strategies, ...variants])).digest('hex');
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual([saved.profile, saved.config], [metadata.fingerprint, config]);
      continue;
    }
    // The paired report accounts for failed model responses from their traces.
    // Never replace that first attempt with a retry under the same tag.
    if (existing.some(file => file.startsWith(key + '-') && file.endsWith('.jsonl'))) {
      console.warn(key, 'existing attempt without a result, inspect the trace in the paired report');
      continue;
    }
    jobs.push(async () => {
      try {
        const { result, trace } = await traceSample(dir, key, async () => {
          const variant = pair?.[arm] ?? arm;
          if (comparison && delivery) return comparison.runDelivery(arm, scenario as DeliveryCase, 'recheck-' + i, model);
          if (comparison) return comparison.runRecheck(variant, scenario as RecheckCase, 'recheck-' + i, model);
          // The original stage experiment varied only the handoff strategy.
          const strategy = production ? 'native' : live ? 'D' : arm;
          return policy.recheckArm.run(live ? variant : 'A', () =>
            runStage(strategy, scenario as StageCase, scenario + '-' + i, model));
        });
        assert.ok(trace);
        writeFileSync(file, JSON.stringify({ key, i, scenario, arm, model: metadata.model,
          profile: metadata.fingerprint, config, result, trace }), { flag: 'wx', mode: 0o600 });
        console.log(key, result.passed, result.thresholds.length, result.compacted.length, result.cuts,
          result.executions.length, result.reads, result.elapsedMs);
      } catch (error) {
        console.error(key, error instanceof Error ? error.name + ' ' + error.message.slice(0, 230) : 'Evaluation error');
        process.exitCode = 1;
      }
    });
  }
}
console.log(metadata.model, dir, jobs.length, 'samples');
await Promise.all(Array.from({ length: parallel }, async () => {
  while (jobs.length) await jobs.shift()!();
}));
