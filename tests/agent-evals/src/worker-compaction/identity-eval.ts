import './identity-hooks';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RootBudget } from './stage';
import { budgetOutcome } from './worker-production-score';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const { arms, study, verifyPrompts } = await import('./identity-prompts');
const { resolveLlmGenerationReserveTokens } = await import('../../../../services/host/src/config/llmModelPresets');
const { createDecisionEvalModel, readResolvedProfile } = await import('../scripts/decision-eval-model');
const { runViewRoot } = await import('./worker-view-root');
const { traceSample } = await import('./trace');
const { events } = await import('./worker-crossing');

const [, , tag, repeats = '3', suite = 'root'] = process.argv;
assert.ok(suite === 'root' || suite === 'snapshot');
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
const dir = join('.eval-results', 'identity-' + tag, suite === 'snapshot' ? 'snapshot' : '');
mkdirSync(dir, { recursive: true, mode: 0o700 });

const paired = ['resume', 'correction', 'gap'] as const;
const { cuts, loadCut } = await import('./handoff-wording');
const cases = suite === 'snapshot' ? cuts.map(cut => ({
  mode: 'snapshot' as const, scenario: cut.id, source: loadCut(cut, process.env.HANDOFF_TRACES),
})) : [
  ...([...paired, 'settled', 'live'] as const).map(scenario => ({ mode: 'normal' as const, scenario })),
  ...paired.map(scenario => ({ mode: 'stress' as const, scenario })),
];
const queue = Array.from({ length: +repeats }, (_, i) => cases.flatMap((item, k) =>
  arms.map((_, j) => {
    const arm = arms[(i + j + k) % arms.length];
    return { ...item, arm, i, key: [item.mode, item.scenario, i, arm].join('-') };
  }))).flat();

async function sample(job: typeof queue[number]) {
  const { key, arm, i } = job;
  const file = join(dir, key + '.json');
  if (job.mode === 'snapshot') {
    const { runSnapshot } = await import('./identity-snapshot');
    return study.run(arm, () => runSnapshot(job, dir, model, metadata.fingerprint));
  }
  const { scenario, mode } = job;
  const limits = mode === 'normal' ? normal : stress;
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(saved.key === key && saved.profile === metadata.fingerprint);
    assert.deepEqual(saved.limits, limits);
    verifyPrompts(events(dir, saved.trace), arm);
    return;
  }
  const started = Date.now();
  const { trace, result: raw } = await study.run(arm, () => traceSample(dir, key, () =>
    runViewRoot(scenario, scenario + '-' + i, model, model, normal, limits)));
  assert.ok(trace);
  const log = events(dir, trace);
  const counts = verifyPrompts(log, arm);
  const result = { ...raw, ...budgetOutcome(mode, scenario, raw) };
  const stats = { counts, ms: Date.now() - started, tokens: log.reduce((n, e) => n + (e.usage?.totalTokens ?? 0), 0),
    summaries: log.filter(e => e.role === 'summary').length };
  writeFileSync(file, JSON.stringify({ ...job, model: metadata.model, profile: metadata.fingerprint, limits,
    stats, trace, result }), { flag: 'wx', mode: 0o600 });
  console.log(key, result.passed ?? 'observation', result.rereads, result.duplicates.length, stats.summaries, stats.ms);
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
