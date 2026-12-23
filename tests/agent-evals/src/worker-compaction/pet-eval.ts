import './identity-hooks';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RootBudget } from './stage';
import { createHash } from 'node:crypto';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const { arms, study, verifyPrompts } = await import('./pet-prompts');
const { resolveLlmGenerationReserveTokens } = await import('../../../../services/host/src/config/llmModelPresets');
const { createDecisionEvalModel, readResolvedProfile } = await import('../scripts/decision-eval-model');
const { runPetRoot, scenarios } = await import('./pet-root');
const { petHostContext } = await import('./pet-host');
const context = await petHostContext();
const { traceSample } = await import('./trace');
const { events } = await import('./worker-crossing');

const [, , tag, repeats = '3'] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
const profileId = 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
const { config } = readResolvedProfile(profileId, process.env);
assert.equal(metadata.model, 'deepseek-v4.1-flash');
assert.equal(config.modelProfileFingerprint, metadata.fingerprint);
assert.ok(config.contextWindowTokens);
const reserve = resolveLlmGenerationReserveTokens(config);
const normal: RootBudget = {
  contextWindowTokens: config.contextWindowTokens, generationReserveTokens: reserve,
  subagentContextWindowTokens: config.subagentContextWindowTokens ?? config.contextWindowTokens,
  subagentGenerationReserveTokens: reserve,
};
const stress = { ...normal, subagentContextWindowTokens: 23_000, subagentGenerationReserveTokens: 9_500 };
const dir = join('.eval-results', 'pet-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const cases = [
  ...scenarios.map(scenario => ({ mode: 'normal', scenario })),
  ...(['correction', 'gap', 'plan', 'asked'] as const).map(scenario => ({ mode: 'stress', scenario })),
];
const queue = Array.from({ length: +repeats }, (_, i) => cases.flatMap(({ mode, scenario }, k) =>
  arms.map((_, j) => {
    const arm = arms[(i + j + k) % arms.length];
    return { mode, scenario, arm, i, key: [mode, scenario, i, arm].join('-') };
  }))).flat();

const fingerprint = createHash('sha256').update(JSON.stringify(context));
for (const source of ['pet-root.ts', 'pet-prompts.ts', 'fixture.ts']) {
  fingerprint.update(readFileSync(new URL(source, import.meta.url)));
}
const inputs = fingerprint.digest('hex');
async function sample(job: typeof queue[number]) {
  const { key, arm, scenario, mode, i } = job;
  const file = join(dir, key + '.json');
  const limits = mode === 'normal' ? normal : stress;
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(saved.key === key && saved.profile === metadata.fingerprint && saved.inputs === inputs);
    assert.deepEqual(saved.limits, limits);
    verifyPrompts(events(dir, saved.trace), arm, context);
    return;
  }
  const started = Date.now();
  const { trace, result } = await study.run(arm, () => traceSample(dir, key, () =>
    runPetRoot(scenario, 'pet-' + i, model, context, normal, limits)));
  assert.ok(trace);
  const log = events(dir, trace);
  const counts = verifyPrompts(log, arm, context);
  const stats = { counts, ms: Date.now() - started, tokens: log.reduce((n, e) => n + (e.usage?.totalTokens ?? 0), 0),
    summaries: log.filter(e => e.role === 'summary').length };
  writeFileSync(file, JSON.stringify({ ...job, model: metadata.model, inputs, profile: metadata.fingerprint, limits,
    stats, trace, result }), { flag: 'wx', mode: 0o600 });
  console.log(key, result.ledgerAndDetails, result.rereads, result.duplicates.length, stats.summaries, stats.ms);
}

console.log(metadata.model, dir, queue.length, normal);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const job = queue.shift()!;
    try {
      await sample(job);
    } catch (error) {
      console.error(job.key, error instanceof Error ? error.name : 'Error',
        error instanceof assert.AssertionError ? error.message.slice(0, 70) : '');
      process.exitCode = 1;
    }
  }
}));
