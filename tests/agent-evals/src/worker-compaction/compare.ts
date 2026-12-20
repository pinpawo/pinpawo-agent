import './eval';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { summaryPrompts, variants } from './prompts';

// Resolve the graph only after eval.ts has installed the process-local hook.
const { run } = await import('./run');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const [, , label, mode, repeat = '3'] = process.argv;
assert.match(label ?? '', /^[a-z0-9_-]+$/i);
assert.ok(mode === 'live' || mode === 'frozen' || mode === 'late');
const dir = resolve('.eval-results', 'worker-prompts-' + label);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 4);
assert.ok(Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
assert.ok(Number.isInteger(+repeat) && +repeat >= 1);
const jobs: (() => Promise<void>)[] = [];
for (let i = 0; i < Number(repeat); i++) {
  const cases = mode === 'live' ? ['multi', 'revised'] as const
    : mode === 'late' ? ['document', 'code'] as const : ['document', 'code', 'freight'] as const;
  for (const scenario of cases) {
    const seed = scenario + '-' + i;
    for (const variant of variants.slice(i % 4).concat(variants.slice(0, i % 4))) {
      const name = (mode === 'late' ? 'late-' : '') + seed + '-' + variant;
      const file = join(dir, name + '.json');
      const prompt = createHash('sha256').update(summaryPrompts[variant] ?? 'native').digest('hex');
      if (existsSync(file)) {
        const row = JSON.parse(readFileSync(file, 'utf8'));
        assert.equal(row.profile, metadata.fingerprint);
        assert.equal(row.prompt, prompt);
        continue;
      }
      jobs.push(async () => {
        try {
          // Never share the generated summary between prompt arms. The digest
          // covers the common messages before the first summary is generated.
          const row = scenario === 'multi' || scenario === 'revised'
            ? await run('B', scenario, seed, model, {}, variant)
            : await (await import('./frozen')).replay(scenario, seed, model, variant, mode === 'late');
          writeFileSync(file, JSON.stringify({ ...row, variant, mode, prompt, profile: metadata.fingerprint, model: metadata.model }),
            { flag: 'wx', mode: 0o600 });
          console.log(name, row.passed, 'cuts', row.cuts.length);
        } catch (error) {
          console.error(name, error instanceof Error ? error.name + ' ' + error.message.slice(0, 170) : 'Error');
          process.exitCode = 1;
        }
      });
    }
  }
}
console.log(metadata.model, dir, jobs.length);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (jobs.length) await jobs.shift()!();
}));
