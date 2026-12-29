import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MemorySaver } from '@langchain/langgraph';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { gradeTurn, parallelCases, stressCases, trialCase } from './parallel-cases';
import { continuation, trial } from './parallel-trial';
import type { Arm } from './parallel-supervisor';
import { createDecisionEvalModel } from './scripts/decision-eval-model';
import { Script } from './queue-root-fixture';

type Result = Awaited<ReturnType<typeof trial>>;

function summarize(results: Result[]) {
  console.table([...new Set(results.map(r => r.arm))].sort().map(arm => {
    const samples = results.filter(r => r.arm === arm);
    const calls = samples.flatMap(r => r.calls);
    const turns = samples.flatMap(r => r.turns);
    const groups = turns.flatMap(t => t.groups);
    const resumed = turns.flatMap(t => t.resumed ?? []);
    // Count a rejected response once, never per tool. An executed Worker
    // failure can also be an error ToolMessage, including within a batch.
    const rejected = turns.flatMap(t => {
      const dispatched = new Set(t.records.map(r => r.id));
      const errors = new Set(t.errors.map(e => e.id));
      return calls.filter(c => c.role === 'supervisor' && c.runId === t.runId && c.tools.length > 1
        && c.tools.some(tool => ['update_plan', 'delegate_capability'].includes(tool.name))
        && c.tools.every(tool => tool.id && errors.has(tool.id) && !dispatched.has(tool.id)));
    });
    return {
      arm, trials: samples.length, passed: samples.filter(r => r.passed).length,
      supervisor: calls.filter(c => c.role === 'supervisor').length,
      worker: calls.filter(c => c.role === 'worker').length,
      tokens: calls.every(c => c.usageKnown) ? calls.reduce((n, c) => n + c.tokens, 0) : null,
      meanMs: Math.round(samples.reduce((n, r) => n + r.wallMs, 0) / samples.length),
      rejected: rejected.length, joined: groups.length,
      modelOverlap: groups.filter(g => g.modelOverlap).length, toolOverlap: groups.filter(g => g.toolOverlap).length,
      multiReview: turns.filter(t => t.maxWaiting > 1).length,
      unpublished: turns.reduce((n, t) => n + (t.unpublished?.length ?? 0), 0),
      prior: resumed.length, visible: resumed.some(e => e.visible === null) ? null : resumed.filter(e => e.visible).length,
      redelegated: resumed.filter(e => e.redelegated).length, reissued: resumed.filter(e => e.reissued).length,
      partialReportErrors: samples.filter(r => r.failures.includes('partial-report')).length,
    };
  }));
}

const report = process.argv.indexOf('--report');
if (report !== -1) {
  const saved = JSON.parse(readFileSync(process.argv[report + 1], 'utf8'));
  console.log(saved.model, saved.scenarios, 'errors', saved.errors.length);
  // Use the same diagnostics for archived trials without modifying their
  // files. Older reports did not capture visible codes, so visibility is null.
  for (const result of saved.results as Result[]) {
    const prior = new Set<string>();
    for (const turn of result.turns) {
      turn.resumed = continuation(result.effects.filter(e => prior.has(e.runId)),
        result.effects.filter(e => e.runId === turn.runId),
        result.calls.filter(c => c.runId === turn.runId), turn.records);
      prior.add(turn.runId);
    }
    // Check the first turn on its own. A later reply cannot repair missing work.
    if (result.scenario !== 'reject') continue;
    const first = result.turns[0];
    const partial = gradeTurn(trialCase(result.scenario, result.repeat), 0,
      result.effects.filter(e => e.runId === first.runId), first.reply);
    for (const failure of partial) {
      if (!result.failures.includes(failure)) result.failures.push(failure);
      result.passed = false;
    }
  }
  summarize(saved.results);
  process.exit(0);
}

const names = Object.keys(parallelCases);
const available = names.concat(Object.keys(stressCases));
if (process.argv.includes('--list')) {
  console.log(JSON.stringify(available));
  process.exit(0);
}
const scenarios = process.env.EVAL_CASES?.split(',') ?? names;
// This check uses the actual compiled graph, including local uncommitted work.
// For A/B, copy the eval files into a checkout of 5fb1d262 and run there.
const probe = new Script([]);
const graph = createOrchestratorGraph({
  checkpoint: new MemorySaver(), models: { act: probe, answer: probe, subagent: probe },
});
const supported = 'parallel' in graph.nodes ? ['C'] : ['A', 'B'];
const arms = (process.env.PARALLEL_ARMS ?? supported.join(',')).split(',') as Arm[];
const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 3);
const concurrency = Number(process.env.PARALLEL_TRIALS ?? 4);
if (!arms.every(a => supported.includes(a))) throw new Error('This production graph supports arms ' + supported.join(','));
if (!scenarios.every(s => available.includes(s))
  || ![concurrency, repeats].every(n => Number.isInteger(n) && n > 0 && n <= 10)) throw new Error('Invalid trial selection');
const series = process.env.PARALLEL_SEED ?? randomUUID();
const dir = resolve(process.env.PARALLEL_OUTPUT_DIR ?? '.eval-results/parallel-' + randomUUID());
mkdirSync(dir, { recursive: true, mode: 0o700 });
const path = dir + '/report.json';
const profileId = process.env.PROMPT_EVAL_PROFILE_ID ?? 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
const header = { series, repeats, scenarios, arms, concurrency, model: metadata.model, fingerprint: metadata.fingerprint };
console.log(JSON.stringify({ ...header, path }));
const results: Result[] = [];
const errors: { scenario: string; repeat: number; arm: Arm; kind: string }[] = [];
const jobs = Array.from({ length: repeats }, (_, i) => scenarios.flatMap((scenario, j) =>
  arms.map((_, k) => ({ arm: arms[(i + j + k) % arms.length], scenario, repeat: i + 1 })))).flat();
async function run() {
  for (let job; (job = jobs.shift());) {
    const { arm, scenario, repeat } = job;
    try {
      const result = await trial(arm, scenario, repeat, series + '/' + scenario + '/' + repeat, model);
      results.push(result);
      console.log(scenario, repeat, arm, result.failures, 'parallel', result.turns.flatMap(t => t.groups).length,
        'models', result.calls.length, 'ms', result.wallMs);
    } catch (error) {
      const kind = error instanceof Error ? error.name : 'UnknownError';
      errors.push({ ...job, kind });
      // Never persist provider errors, headers, or response bodies.
      console.error(scenario, repeat, arm, kind, error instanceof Error
        ? error.stack?.split('\n').filter(s => s.startsWith('    at ') && s.includes('/parallel-')).slice(0, 2) : []);
    }
    writeFileSync(path + '.tmp', JSON.stringify({ ...header, results, errors }, null, 2), { mode: 0o600 });
    renameSync(path + '.tmp', path);
  }
}
await Promise.all(Array.from({ length: concurrency }, run));
summarize(results);
console.log('scored', results.length, 'passed', results.filter(r => r.passed).length, 'errors', errors.length);
process.exitCode = errors.length ? 2 : results.some(r => !r.passed) ? 1 : 0;
