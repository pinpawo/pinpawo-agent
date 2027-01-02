import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import type { Coverage, ReplaySample } from './worker-view-replay';
import type { ViewArm } from './worker-view';
import type { ScopeScenario } from './worker-role-scope';
import type { ReplayScenario } from './worker-view-run';

// Install before loading the graph. No historical budget or Supervisor adapters.
process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
registerHooks({
  resolve(name, context, next) {
    const parent = context.parentURL;
    if ((parent?.endsWith('/subagent/createSubagent.ts') && name === '../prompts/systemPrompt')
      || (parent?.endsWith('/capabilityExecution/runner.ts') && name === '../../../subagent/createSubagent')) {
      return { url: new URL('./worker-view-adapter.ts', import.meta.url).href, shortCircuit: true };
    }
    return next(name, context);
  },
});
const { arms, roleArms, boundaryArms, finishArms, upstreamArms, governing, replayView, viewArm } = await import('./worker-view');
const { runRoleScope } = await import('./worker-role-scope');
const { loadReplay } = await import('./worker-view-replay');
const { runViewReplay } = await import('./worker-view-run');
const { runViewRoot } = await import('./worker-view-root');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const { traceSample } = await import('./trace');
const [, , tag, suite, repeats = '3', experiment = 'views'] = process.argv;
assert.ok(['views', 'roles', 'boundary', 'finish', 'upstream'].includes(experiment));
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(['root', 'roomy', 'done', 'changes', 'coverage'].includes(suite)
  || (['scope', 'unlocated', 'recent'].includes(suite) && experiment !== 'views'));
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
const dir = join('.eval-results', 'worker-view-' + tag);
mkdirSync('.eval-results', { recursive: true, mode: 0o700 });
mkdirSync(dir, { mode: 0o700 });
const source = process.env.VIEW_TRACES ?? '.eval-results/worker-continuity-live-b';
const scopeSource = process.env.SCOPE_TRACES ?? '.eval-results/worker-view-views-roomy';
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });

type Job = { arm: ViewArm; i: number } & (
  { kind: 'root'; scenario: 'live' | 'roomy' | 'correction' | 'gap' }
  | { kind: 'scope'; scenario: ScopeScenario }
  | { kind: 'replay'; scenario: ReplayScenario; sample: ReplaySample; coverage: Coverage }
);
const jobs: Job[] = [];
const variants: readonly ViewArm[] = {
  views: suite === 'coverage' ? arms : [...arms, 'D-results'] as const,
  roles: roleArms, boundary: boundaryArms, finish: finishArms, upstream: upstreamArms,
}[experiment]!;
for (let i = 0; i < +repeats; i++) {
  const rotation = i % variants.length;
  const order = [...variants.slice(rotation), ...variants.slice(0, rotation)];
  if (suite === 'scope') {
    for (const scenario of ['start', 'late', 'write'] as const)
      for (const arm of order) jobs.push({ kind: 'scope', i, scenario, arm });
  } else if (suite === 'roomy') {
    for (const arm of order) jobs.push({ kind: 'root', i, scenario: 'roomy', arm });
  } else if (suite === 'root') {
    for (const scenario of ['live', 'correction', 'gap'] as const)
      for (const arm of order) jobs.push({ kind: 'root', i, scenario, arm });
  } else {
    for (const sample of ['live-2', 'live-3', 'live-4'] as const) {
      const cases: ReplayScenario[] = suite === 'changes' ? ['correction', 'gap']
        : suite === 'unlocated' || suite === 'recent' ? [`${suite}6`, `${suite}11`] : ['done'];
      const coverage: Coverage[] = suite === 'coverage' ? ['prefix', 'relevant'] : ['original'];
      for (const scenario of cases) for (const arm of order) for (const pages of coverage)
        jobs.push({ kind: 'replay', i, scenario, arm, sample, coverage: pages });
    }
  }
}

type Event = { role?: string; turn?: number; messages?: unknown[]; usage?: { totalTokens?: number } };
async function run(job: Job) {
  const { scenario, i, arm } = job;
  const key = [i, scenario, arm, ...(job.kind === 'replay' ? [job.sample, job.coverage] : [])].join('-');
  try {
    // Restore writes before attaching callbacks. Never include seeded operations in new effects.
    const frozen = job.kind === 'replay' ? await loadReplay(source, job.sample, job.coverage) : null;
    const start = Date.now();
    const { trace, result } = await traceSample(dir, key, async () => {
      if (job.kind === 'scope') return runRoleScope(scopeSource, job.scenario, governing(arm), model);
      if (job.kind === 'root') {
        const seed = (job.scenario === 'roomy' ? 'live' : job.scenario) + '-' + i;
        return viewArm.run(arm, () => runViewRoot(job.scenario, seed, model));
      }
      return runViewReplay(replayView(frozen!.messages, arm), frozen!.task, job.scenario, model);
    });
    assert.ok(trace);
    const rows: Event[] = readFileSync(join(dir, trace), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const first = rows.find(r => r.role === 'worker' && r.turn !== 1);
    const stats = { ms: Date.now() - start, tokens: rows.reduce((n, r) => n + (r.usage?.totalTokens ?? 0), 0),
      summaries: rows.filter(r => r.role === 'summary').length, pages: frozen?.pages,
      input: first && createHash('sha256').update(JSON.stringify(first.messages)).digest('hex') };
    writeFileSync(join(dir, key + '.json'), JSON.stringify({ ...job, key, model: metadata.model,
      profile: metadata.fingerprint, trace, stats, result }), { mode: 0o600, flag: 'wx' });
    console.log(key, result.passed, 'rereads', result.rereads, 'duplicates', result.duplicates.length, stats.tokens);
  } catch (error) {
    console.error(key, error instanceof Error ? error.name + ' ' + error.message.slice(0, 170) : 'Evaluation error');
    process.exitCode = 1;
  }
}
const only = process.env.EVAL_VIEW_ARM;
const scenario = process.env.EVAL_VIEW_SCENARIO;
const selected = jobs.filter(job => (!only || job.arm === only) && (!scenario || job.scenario === scenario));
assert.ok(selected.length, 'No matching arm or scenario');
console.log(metadata.model, dir, selected.length);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (selected.length) await run(selected.shift()!);
}));
