// node --import tsx/esm src/worker-compaction/worker-production-eval.ts <tag> <before|current> [repeats]
// Separate processes keep the production graph free of prompt adapters.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { SUBAGENT_GOVERNING_PROMPT as baseline } from './worker-baseline';
import { SUBAGENT_GOVERNING_PROMPT as production } from '../../../../packages/pet-agent/src/subagent/prompts/templates/governing.prompt';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, arm, repeats = '5'] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 4);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(arm === 'before' || arm === 'current');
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
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const { runViewRoot } = await import('./worker-view-root');
const { traceSample } = await import('./trace');
const { events } = await import('./worker-crossing');
const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
assert.equal(metadata.model, 'deepseek-v4.1-flash');
const dir = join('.eval-results', 'worker-view-' + tag);
const scenarios = ['live', 'roomy', 'correction', 'gap'] as const;
const queue = Array.from({ length: +repeats }, (_, i) => scenarios.map(scenario =>
  ({ i, scenario, key: [i, scenario, arm].join('-') }))).flat();

async function run(job: typeof queue[number]) {
  const { i, scenario, key } = job;
  const seed = (scenario === 'roomy' ? 'live' : scenario) + '-' + i;
  const start = Date.now();
  const { trace, result } = await traceSample(dir, key, () => runViewRoot(scenario, seed, model, model));
  assert.ok(trace);
  const log = events(dir, trace);
  const workers = log.filter(e => e.role === 'worker');
  const expected = arm === 'before' ? baseline : production;
  // Entry may answer directly. Keep those outcomes even if no Worker ran.
  for (const e of workers) assert.ok(e.messages?.[0].content.startsWith(expected), key);
  const stats = { ms: Date.now() - start, tokens: log.reduce((n, e) => n + (e.usage?.totalTokens ?? 0), 0),
    summaries: log.filter(e => e.role === 'summary').length };
  writeFileSync(join(dir, key + '.json'), JSON.stringify({ ...job, kind: 'root', arm,
    model: metadata.model, profile: metadata.fingerprint, trace, stats, result }), { mode: 0o600, flag: 'wx' });
  console.log(key, result.passed, result.rereads, result.duplicates.length, stats.summaries, stats.ms);
}

mkdirSync('.eval-results', { recursive: true, mode: 0o700 });
mkdirSync(dir, { mode: 0o700 });
console.log(metadata.model, dir, queue.length);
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
