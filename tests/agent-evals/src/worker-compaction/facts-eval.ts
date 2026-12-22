import './eval';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { factArms, factPrompts } from './prompts';
import type { Chain } from './locations';
import type { Snapshot } from './paired';

const { digest, locate, unnumbered } = await import('./locations');
const { replay } = await import('./frozen');
const { probeCarry } = await import('./carry-replay');
const { traceSample } = await import('./trace');
const { createEvalLangfuse } = await import('./trace-langfuse');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const [, , tag, repeat = '6', scope = 'all'] = process.argv;
assert.ok(scope === 'all' || scope === 'direct-cold');
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10);
assert.ok(Number.isInteger(+repeat) && +repeat > 0);
const dir = join('.eval-results', 'worker-facts-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const langfuse = createEvalLangfuse();
const jobs: (() => Promise<void>)[] = [];
for (let i = 0; i < +repeat; i++) {
  for (const arm of i % 2 ? [...factArms].reverse() : factArms) {
    if (scope === 'direct-cold' && arm !== 'direct') continue;
    const summaryPrompt = factPrompts[arm];
    const prompt = digest(summaryPrompt);
    async function sample<T>(name: string, execute: () => Promise<T>): Promise<T> {
      const key = [i, arm, name].join('-');
      const file = join(dir, key + '.json');
      if (existsSync(file)) {
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        assert.equal(saved.profile, metadata.fingerprint);
        assert.equal(saved.prompt, prompt);
        return saved.result;
      }
      const source = name === 'late' ? 'partial' : name === 'replace' ? 'stable' : undefined;
      const { result, trace } = await traceSample(dir, key, execute, langfuse.callback(tag + '/' + key),
        source && [i, arm, source].join('-'));
      writeFileSync(file, JSON.stringify({ i, arm, name, trace, result, prompt, model: metadata.model, profile: metadata.fingerprint }),
        { flag: 'wx', mode: 0o600 });
      console.log(key);
      return result;
    }

    // Never share a generated summary across prompts. Within each arm,
    // restore exactly the same pre-change history for each continuation.
    jobs.push(async () => {
      const snapshot: Snapshot = {};
      for (const scenario of ['partial', 'late', 'done'] as const) {
        const row = await sample(scenario, () => probeCarry('carry-' + i, scenario, 'tail',
          model, scenario === 'done' ? {} : snapshot, 13000, summaryPrompt));
        if (scenario === 'partial') {
          snapshot.digest = row.digest;
          snapshot.summary = Promise.resolve(row.summary);
        }
      }
    });
    if (scope === 'direct-cold') continue;
    for (const kind of ['document', 'code'] as const) {
      jobs.push(async () => { await sample(kind, () => replay(kind, kind + '-' + i, model, arm, true)); });
    }
    jobs.push(async () => {
      let chain: Chain = [];
      for (const revision of ['stable', 'replace'] as const) {
        const row = await sample(revision, async () => {
          const outcome = await locate(i, arm, revision, model, chain);
          return { outcome, chain };
        });
        chain = row.chain;
      }
      await sample('control', () => unnumbered(i, arm, model));
    });
  }
}
console.log(metadata.model, dir, jobs.length);
await Promise.all(Array.from({ length: concurrency }, async () => {
  while (jobs.length) {
    try { await jobs.shift()!(); }
    catch (error) {
      console.error(error instanceof Error ? error.name + ' ' + error.message.slice(0, 180) : 'Evaluation error');
      process.exitCode = 1;
    }
  }
})).finally(() => langfuse.shutdown());
