// A separate graph import per process keeps role views and model settings isolated.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { installViews } from '../overlay';
import { writingCases } from './cases';
import { scenarios } from '../cases';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [suite, series, arm] = process.argv.slice(2);
const arms = ['A', 'B', 'C', 'D'] as const;
if (!['flow', 'summary', 'writing', 'replay'].includes(suite) || !/^[a-z0-9_-]+$/i.test(series ?? '')) {
  throw new Error('Expected flow|summary|writing|replay and a series name');
}
const dir = resolve('.eval-results', 'views-' + series);
mkdirSync(dir, { recursive: true, mode: 0o700 });
if (suite !== 'summary' && !arm) {
  const results = await Promise.all((suite === 'replay' ? arms.slice(1) : arms).map(a => new Promise<number>((ok, fail) => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', process.argv[1], suite, series, a], { stdio: 'inherit' });
    child.on('error', fail).on('exit', code => ok(code ?? 2));
  })));
  process.exit(Math.max(...results));
}
if (arm) {
  if (arm !== 'A' && arm !== 'B' && arm !== 'C' && arm !== 'D') throw new Error('Invalid arm');
  installViews(arm);
}
const { createDecisionEvalModel } = await import('../../scripts/decision-eval-model');
const profileId = process.env.PROMPT_EVAL_PROFILE_ID ?? 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
const { runCase } = await import('../../current-work/trial');
const { observeTurn } = await import('../observe');
const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? (suite === 'flow' || suite === 'replay' ? 1 : 2));
const concurrency = Number(process.env.GOAL_CONCURRENCY ?? 2);
if (![repeats, concurrency].every(n => Number.isInteger(n) && n >= 1 && n <= 10)) throw new Error('Invalid count');
const names = Object.keys(suite === 'flow' ? scenarios : writingCases);
const jobs = Array.from({ length: repeats }, (_, n) => names.flatMap((scenario, j) =>
  (suite === 'summary' ? ['compact'] : ['full', 'compact']).map((_, k, all) => ({
    scenario, variant: all[(n + j + k) % all.length], repeat: n + 1,
  })))).flat();
const header = { series, suite, arm, model: metadata.model, fingerprint: metadata.fingerprint };
console.log({ suite, arm, model: metadata.model, dir, count: jobs.length });
let errors = 0;
async function run() {
  for (let job; (job = jobs.shift());) {
    const { scenario, variant, repeat } = job;
    const key = [suite, arm, scenario, variant, repeat].filter(Boolean).join('-');
    const path = resolve(dir, key + '.json');
    if (existsSync(path)) {
      const done = JSON.parse(readFileSync(path, 'utf8'));
      if (done.fingerprint !== header.fingerprint) throw new Error('Cannot mix profiles');
      continue;
    }
    try {
      let result;
      if (suite === 'flow') {
        const trace: ReturnType<typeof observeTurn>[] = [];
        const data = await runCase(scenarios[scenario], variant === 'full' ? 'long' : 'compact',
          [series, scenario, repeat].join('/'), model, (state, calls) => trace.push(observeTurn(state, calls)));
        result = { ...data, trace };
        console.log(key, data.executed, data.reported);
      } else {
        const { trial } = await import('./trial');
        result = await trial(suite, dir, job, model);
        console.log(key, 'ok');
      }
      writeFileSync(path, JSON.stringify({ ...header, ...job, ...result }), { mode: 0o600, flag: 'wx' });
    } catch (error) {
      errors++;
      console.error(key, error instanceof Error ? error.name : 'UnknownError');
    }
  }
}
await Promise.all(Array.from({ length: concurrency }, run));
process.exitCode = errors ? 2 : 0;
