// Start a fresh process per arm so the production graph is never loaded with eval hooks.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { scenarios } from './cases';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [arm, series] = process.argv.slice(2);
if (!['A', 'B', 'C'].includes(arm) || !/^[a-z0-9_-]+$/i.test(series ?? '')) throw new Error('Expected A|B|C and a series ID');
if (arm !== 'A') (await import('./overlay')).install(arm === 'C');
const { runCase } = await import('../current-work/trial');
const { observeTurn } = await import('./observe');
const { pairedModels } = await import('./paired');
const paired = process.argv.includes('--paired');
const { createDecisionEvalModel } = await import('../scripts/decision-eval-model');
const { model, metadata } = createDecisionEvalModel({
  profileId: process.env.PROMPT_EVAL_PROFILE_ID ?? 'deepseek-v4-flash-wasu', role: 'subject',
});
const dir = resolve('.eval-results', 'goal-lane-' + series);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 2);
const concurrency = Number(process.env.GOAL_CONCURRENCY ?? 3);
const names = process.env.EVAL_CASES?.split(',') ?? (paired ? ['chain', 'extra', 'revise'] : Object.keys(scenarios));
if (names.some(name => !Object.hasOwn(scenarios, name)) || new Set(names).size !== names.length
    || ![repeats, concurrency].every(n => Number.isInteger(n) && n >= 1 && n <= 10)) throw new Error('Invalid options');
const jobs = Array.from({ length: repeats }, (_, i) => names.flatMap((scenario, j) =>
  ['long', 'compact'].map((_, k, all) => ({ scenario, variant: all[(i + j + k) % 2], repeat: i + 1 })))).flat();
const header = { arm, series, revision, model: metadata.model, fingerprint: metadata.fingerprint, paired };
console.log({ arm, dir, model: metadata.model, jobs: jobs.length });
let errors = 0, failures = 0;
async function run() {
  for (let job; (job = jobs.shift());) {
    const { scenario, variant, repeat } = job;
    const key = [arm, scenario, variant, repeat].join('-');
    const trace: ReturnType<typeof observeTurn>[] = [];
    let result;
    try {
      const subject = paired ? pairedModels(scenario, model) : model;
      result = await runCase(scenarios[scenario], variant, [series, scenario, repeat].join('/'), subject,
        (state, calls) => trace.push(observeTurn(state, calls)));
      if (paired && (result.turns.slice(0, -1).some(t => t.execution.length || t.reporting.length)
        || result.turns.at(-1)?.route !== 'continue' || trace.at(-1)?.explicit)) throw new Error('Unpaired setup');
      if (!result.executed || !result.reported) failures++;
      console.log(key, ...result.turns.map(t => [...t.execution, ...t.reporting].join(',') || 'ok'));
    } catch (e) {
      result = { error: e instanceof Error ? e.name : 'UnknownError' };
      console.error(key, result.error);
      errors++;
    }
    writeFileSync(resolve(dir, key + '.json'), JSON.stringify({ ...header, ...job, ...result, trace }),
      { mode: 0o600, flag: 'wx' });
  }
}
await Promise.all(Array.from({ length: concurrency }, run));
console.log({ arm, errors, failures });
process.exitCode = errors ? 2 : failures ? 1 : 0;
