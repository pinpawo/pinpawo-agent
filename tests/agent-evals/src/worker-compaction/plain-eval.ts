import './eval';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { evidenceCases } from './evidence-prompts';
import { factPrompts } from './prompts';

const { probeCarry } = await import('./carry-replay');
const { traceSample } = await import('./trace');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const { positionals: [tag, repeat = '6'], values: { interrupt } } = parseArgs({
  allowPositionals: true, options: { interrupt: { type: 'boolean' } },
});
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 8);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10);
assert.ok(Number.isInteger(+repeat) && +repeat > 0);
const dir = join('.eval-results', 'worker-plain-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const prompt = createHash('sha256').update(factPrompts.direct).digest('hex');
const jobs: (() => Promise<void>)[] = [];
const cases = interrupt ? ['interrupted'] as const : evidenceCases;

// Pair the actual operations, not the resulting summaries. Each sample pays
// for every model call, including the first cut and any refresh at re-entry.
for (let i = 0; i < +repeat; i++) {
  for (const [offset, scenario] of cases.entries()) {
    const revision = scenario === 'gap' || scenario === 'correction' || scenario === 'implicit' ? scenario : undefined;
    const twoCuts = scenario === 'current' || scenario === 'late';
    const history = scenario === 'interrupted' ? 'late' : scenario === 'done' || twoCuts ? scenario : 'partial';
    let digest: string | undefined;
    for (const arm of (i + offset) % 2 ? ['B', 'A'] : ['A', 'B']) {
      const policy = arm === 'A' ? 'tail' : 'plain';
      const key = [i, arm, scenario].join('-');
      const file = join(dir, key + '.json');
      const config = createHash('sha256').update(JSON.stringify([key, prompt, policy, history, twoCuts])).digest('hex');
      jobs.push(async () => {
        if (existsSync(file)) {
          const saved = JSON.parse(readFileSync(file, 'utf8'));
          assert.deepEqual([saved.profile, saved.config], [metadata.fingerprint, config]);
          digest ??= saved.result.digest;
          assert.equal(saved.result.digest, digest);
          return;
        }
        const execute = () => probeCarry('carry-' + i, history, policy, model, {}, 13000, factPrompts.direct,
          { arm: 'F', twoCuts, askAttribution: twoCuts, revision, abortAfterWrite: scenario === 'interrupted' });
        const { result, trace } = await traceSample(dir, key, execute);
        assert.ok(trace && result.digest);
        digest ??= result.digest;
        assert.equal(result.digest, digest);
        const sample = { i, arm, scenario, trace, result: { ...result, scenario },
          config, prompt, model: metadata.model, profile: metadata.fingerprint };
        writeFileSync(file, JSON.stringify(sample), { flag: 'wx', mode: 0o600 });
        console.log(key, result.secondStatus, 'pass', result.passed, 'reads', result.nextReads - (twoCuts ? 10 : 0));
      });
    }
  }
}
console.log(metadata.model, dir, jobs.length, 'samples');
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (jobs.length) {
    try { await jobs.shift()!(); }
    catch (error) {
      console.error(error instanceof Error ? error.name + ' ' + error.message.slice(0, 180) : 'Evaluation error');
      process.exitCode = 1;
    }
  }
}));
