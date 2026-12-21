import './eval';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { plainOptions } from './plain-arms';

const { replaySetup } = await import('./continuity');
const { probeCarry } = await import('./carry-replay');
const { traceSample } = await import('./trace');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const { repeat, dir, arms, cases, continuity, stress } = plainOptions();
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 8);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const jobs: (() => Promise<void>)[] = [];

// Only the continuity comparison fixes all setup summaries within prompt pairs.
for (let i = 0; i < repeat; i++) {
  for (const [offset, scenario] of cases.entries()) {
    const revision = scenario === 'gap' || scenario === 'correction' || scenario === 'implicit' ? scenario : undefined;
    const twoCuts = stress || scenario === 'current' || scenario === 'late';
    const history = scenario === 'interrupted' ? 'late' :
      scenario === 'done' || scenario === 'current' || scenario === 'late' ? scenario : 'partial';
    let digest: string | undefined;
    const width = continuity ? 2 : 1;
    for (let j = 0; j < arms.length / width; j++) {
      const start = ((i + offset + j) % (arms.length / width)) * width;
      const group = arms.slice(start, start + width);
      if ((i + offset) % 2) group.reverse();
      jobs.push(async () => {
        let source: { key: string; trace: string } | undefined;
        for (const { arm, policy, prompt, template, context } of group) {
          const key = [i, arm, scenario].join('-');
          const file = join(dir, key + '.json');
          const spec = [key, prompt, policy, history, twoCuts, ...(continuity ? [context, source?.trace] : [])];
          const config = createHash('sha256').update(JSON.stringify(spec)).digest('hex');
          if (existsSync(file)) {
            const saved = JSON.parse(readFileSync(file, 'utf8'));
            assert.deepEqual([saved.profile, saved.config], [metadata.fingerprint, config]);
            digest ??= saved.result.digest;
            assert.equal(saved.result.digest, digest);
            source = { key, trace: saved.trace };
            continue;
          }
          const setupSummary = source && replaySetup(join(dir, source.trace), source.key, twoCuts ? 4 : 2);
          // All variants use the same earlier F boundary markers in both model views.
          const execute = () => probeCarry('carry-' + i, history, policy, model, {}, 13000, template,
            { arm: 'F', twoCuts, askAttribution: twoCuts && !revision, revision, taskContext: context, setupSummary,
              abortAfterWrite: scenario === 'interrupted' });
          const { result, trace } = await traceSample(dir, key, execute, undefined, source?.key);
          if (setupSummary) assert.equal(setupSummary.inputs.length, twoCuts ? 4 : 2);
          assert.ok(trace && result.digest);
          digest ??= result.digest;
          assert.equal(result.digest, digest);
          const sample = { i, arm, scenario, trace, reusedFrom: source?.key, result: { ...result, scenario },
            config, prompt, model: metadata.model, profile: metadata.fingerprint };
          writeFileSync(file, JSON.stringify(sample), { flag: 'wx', mode: 0o600 });
          source = { key, trace };
          console.log(key, result.secondStatus, 'pass', result.passed, 'reads', result.nextReads - (twoCuts ? 10 : 0));
        }
      });
    }
  }
}
console.log(metadata.model, dir, jobs.length * (continuity ? 2 : 1), 'samples');
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (jobs.length) {
    try { await jobs.shift()!(); }
    catch (error) {
      console.error(error instanceof Error ? error.name + ' ' + error.message.slice(0, 180) : 'Evaluation error');
      process.exitCode = 1;
    }
  }
}));
