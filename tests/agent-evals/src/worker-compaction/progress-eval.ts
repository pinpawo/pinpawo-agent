import './eval';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Snapshot } from './paired';
import { factPrompts } from './prompts';

const { probeCarry } = await import('./carry-replay');
const { traceSample } = await import('./trace');
const { createEvalLangfuse } = await import('./trace-langfuse');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const { positionals: [tag, repeat = '6', replayFrom], values } = parseArgs({
  options: { boundary: { type: 'string' }, baseline: { type: 'string' } }, allowPositionals: true,
});
assert.ok(values.baseline === undefined || values.boundary === undefined, 'use --baseline or --boundary');
const boundary = values.baseline ?? values.boundary;
assert.ok(boundary === undefined || boundary === 'free' || boundary === 'ask');
const baseline = values.baseline ? 'F' : undefined;
const twoCuts = boundary ? boundary === 'ask' : !!replayFrom;
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
if (replayFrom) {
  assert.match(replayFrom, /^[a-z0-9_-]+$/i);
  assert.notEqual(replayFrom, tag);
}
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 8);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10);
assert.ok(Number.isInteger(+repeat) && +repeat > 0);
const dir = join('.eval-results', 'worker-progress-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const prompt = createHash('sha256').update(factPrompts.direct).digest('hex');
const remote = createEvalLangfuse();
const jobs: (() => Promise<void>)[] = [];
const comparison = boundary ? ['D', 'E', 'F'] as const : ['A', 'B', 'C', 'D'] as const;
const arms = baseline ? [baseline] as const : comparison;
// Only reuse the initial history. Every continuation and recap runs afresh.
const sourceHasF = replayFrom && existsSync(join('.eval-results', 'worker-progress-' + replayFrom, '0-F-partial.json'));
const replayArm = replayFrom && boundary ? (sourceHasF ? 'F' : 'D') : undefined;

for (let i = 0; i < +repeat; i++) {
  // Rotate the first arm. The two-ticket history is also shared with late,
  // whose third write falls outside that summary. No continuation is shared.
  const pair = boundary === 'ask' ? ['partial', 'late', 'current'] as const : ['partial', 'late'] as const;
  for (const scenarios of [pair, ['done'] as const]) {
    const snapshot: Snapshot = {};
    const runs = scenarios.flatMap((scenario, offset) => arms.map((_, j) => {
      const arm = arms[(i + j + offset + (scenario === 'done' ? 2 : 0)) % arms.length];
      const key = [i, arm, scenario].join('-');
      return { key, arm, scenario };
    }));
    const source = replayArm ? [i, replayArm, scenarios[0]].join('-') : runs[0].key;
    if (replayFrom) {
      const path = join('.eval-results', 'worker-progress-' + replayFrom, source + '.json');
      const saved = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(saved.profile, metadata.fingerprint);
      assert.equal(saved.prompt, prompt);
      snapshot.digest = saved.result.digest;
      snapshot.summary = Promise.resolve(saved.result.summary);
    }
    async function run({ key, arm, scenario }: typeof runs[number]) {
      const file = join(dir, key + '.json');
      if (existsSync(file)) {
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        assert.equal(saved.profile, metadata.fingerprint);
        assert.equal(saved.prompt, prompt);
        assert.equal(saved.replayFrom, replayFrom);
        assert.equal(saved.boundary, boundary);
        assert.equal(saved.baseline, baseline);
        snapshot.digest ??= saved.result.digest;
        snapshot.summary ??= Promise.resolve(saved.result.summary);
        assert.equal(saved.result.digest, snapshot.digest);
        assert.equal(saved.result.summary, await snapshot.summary);
        return;
      }
      const reused = replayFrom ? replayFrom + '/' + source : key === source ? undefined : source;
      const execute = () => probeCarry('carry-' + i, scenario, 'tail', model, snapshot, 13000, factPrompts.direct,
        { arm, twoCuts, askAttribution: boundary === 'ask' });
      const { result, trace } = await traceSample(dir, key, execute, remote.callback(tag + '/' + key), reused);
      writeFileSync(file, JSON.stringify({ i, arm, scenario, trace, result, prompt, replayFrom, boundary, baseline, replayArm,
        model: metadata.model, profile: metadata.fingerprint }), { flag: 'wx', mode: 0o600 });
      console.log(key, 'pass', result.passed, 'extra', result.duplicates.length,
        'missing', result.missing.length, 'recaps', result.cuts - 1);
    }
    if (replayFrom) {
      for (const next of runs) jobs.push(() => run(next));
    } else {
      jobs.push(async () => {
        await run(runs[0]);
        for (const next of runs.slice(1)) jobs.push(() => run(next));
      });
    }
  }
}
console.log(metadata.model, dir, repeat, 'seeds');
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (jobs.length) {
    try { await jobs.shift()!(); }
    catch (error) {
      console.error(error instanceof Error ? error.name + ' ' + error.message.slice(0, 180) : 'Evaluation error');
      process.exitCode = 1;
    }
  }
})).finally(() => remote.shutdown());
