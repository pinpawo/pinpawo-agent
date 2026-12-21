import './eval';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Arm } from './budget';
const { runStage, scenarios, settings, strategies } = await import('./stage');
const { traceSample } = await import('./trace');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const [, , tag, count = '5', ...requested] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 8);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+count) && +count >= 1 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
for (const value of requested) assert.ok(scenarios.some(s => s === value));
const dir = join('.eval-results', 'worker-stage-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const jobs: (() => Promise<void>)[] = [];
for (let i = 0; i < +count; i++) for (const [j, scenario] of scenarios.entries()) {
  if (requested.length && !requested.includes(scenario)) continue;
  const arms = Object.keys(strategies) as Arm[];
  const offset = (i + j) % arms.length;
  for (const arm of [...arms.slice(offset), ...arms.slice(0, offset)]) {
    const key = [i, arm, scenario].join('-');
    const file = join(dir, key + '.json');
    const config = createHash('sha256').update(JSON.stringify([key, settings, strategies])).digest('hex');
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual([saved.profile, saved.config], [metadata.fingerprint, config]);
      continue;
    }
    jobs.push(async () => {
      try {
        const { result, trace } = await traceSample(dir, key, () => runStage(arm, scenario, scenario + '-' + i, model));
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
