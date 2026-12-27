// <tag> <main|pr> [repeats] [normal|stress] defaults to the Host-budget regression.
// <tag> <before|current> [repeats] compares only governing text in today's Worker layout.
// Separate processes keep the production graph free of prompt adapters.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { SUBAGENT_GOVERNING_PROMPT as baseline } from './worker-baseline';
import { SUBAGENT_GOVERNING_PROMPT as production } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';
import { resolveLlmGenerationReserveTokens } from '../../../../services/host/src/config/llmModelPresets';
import type { RootBudget } from './stage';
import { budgetOutcome } from './worker-production-score';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, arm, repeats = '5', requested] = process.argv;
assert.ok(requested === undefined || requested === 'normal' || requested === 'stress');
const mode = requested ?? (arm === 'main' || arm === 'pr' ? 'normal' : undefined);
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 4);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(mode ? arm === 'main' || arm === 'pr' : arm === 'before' || arm === 'current');
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
if (arm === 'before') {
  registerHooks({
    resolve(name, context, next) {
      if (context.parentURL?.endsWith('/subagent/createSubagent.ts') && name === './prompts/templates/governing.prompt') {
        return { url: new URL('./worker-baseline.ts', import.meta.url).href, shortCircuit: true };
      }
      return next(name, context);
    },
  });
}
const { createDecisionEvalModel, readResolvedProfile } = await import('../scripts/decision-eval-model');
const { runViewRoot } = await import('./worker-view-root');
const { traceSample } = await import('./trace');
const { events } = await import('./worker-crossing');
const profileId = 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
assert.equal(metadata.model, 'deepseek-v4.1-flash');
const { config } = readResolvedProfile(profileId, process.env);
assert.equal(config.modelProfileFingerprint, metadata.fingerprint);
assert.ok(config.contextWindowTokens);
const reserve = resolveLlmGenerationReserveTokens(config);
const normal: RootBudget = {
  contextWindowTokens: config.contextWindowTokens, generationReserveTokens: reserve,
  subagentContextWindowTokens: config.subagentContextWindowTokens ?? config.contextWindowTokens,
  subagentGenerationReserveTokens: reserve,
};
const budget = mode === 'normal' ? normal : undefined;
const { settings } = await import('./stage');
const limits = budget ?? { window: settings.window, reserve: settings.reserve, setupWindow: 64_000 };
const dir = join('.eval-results', 'worker-view-' + (mode ? mode + '-' : '') + tag);
const scenarios = mode ? ['live', 'resume', 'correction', 'gap', 'settled'] as const
  : ['live', 'roomy', 'correction', 'gap'] as const;
const queue = Array.from({ length: +repeats }, (_, i) => scenarios.map(scenario =>
  ({ i, scenario, key: [i, scenario, arm].join('-') }))).flat();

async function run(job: typeof queue[number]) {
  const { i, scenario, key } = job;
  const seed = (scenario === 'roomy' ? 'live' : scenario) + '-' + i;
  const start = Date.now();
  const { trace, result: raw } = await traceSample(dir, key, () => runViewRoot(scenario, seed, model, model, budget));
  const result = mode ? { ...raw, ...budgetOutcome(mode, scenario, raw) } : raw;
  assert.ok(trace);
  const log = events(dir, trace);
  const workers = log.filter(e => e.role === 'worker');
  const expected = arm === 'before' ? baseline : production;
  // Entry may answer directly. Keep those outcomes even if no Worker ran.
  for (const e of workers) {
    assert.ok(e.messages?.[0].content.endsWith(`<section id="framework:governing">\n${expected}\n</section>`), key);
  }
  const stats = { ms: Date.now() - start, tokens: log.reduce((n, e) => n + (e.usage?.totalTokens ?? 0), 0),
    summaries: log.filter(e => e.role === 'summary').length };
  writeFileSync(join(dir, key + '.json'), JSON.stringify({ ...job, kind: 'root', arm, mode, limits,
    model: metadata.model, profile: metadata.fingerprint, trace, stats, result }), { mode: 0o600, flag: 'wx' });
  console.log(key, result.passed ?? 'observation', result.rereads, result.duplicates.length, stats.summaries, stats.ms);
}

mkdirSync('.eval-results', { recursive: true, mode: 0o700 });
mkdirSync(dir, { mode: 0o700 });
console.log(metadata.model, dir, queue.length, limits);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const job = queue.shift()!;
    try {
      await run(job);
    } catch (error) {
      console.error(job.key, error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    }
  }
}));
