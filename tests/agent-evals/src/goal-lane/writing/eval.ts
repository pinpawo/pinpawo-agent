import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDecisionEvalModel } from '../../scripts/decision-eval-model';
import { runCase } from '../../current-work/trial';
import { observeTurn } from '../observe';
import { trial } from './trial';
import { writingCases } from './cases';
import { scenarios } from '../cases';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [suite, series] = process.argv.slice(2);
if (process.argv.length !== 4 || !['flow', 'summary', 'writing', 'replay'].includes(suite)
    || !/^[a-z0-9_-]+$/i.test(series ?? '')) {
  throw new Error('Expected flow|summary|writing|replay and a series name');
}
const dir = resolve('.eval-results', 'views-' + series);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const profileId = process.env.PROMPT_EVAL_PROFILE_ID ?? 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? (suite === 'flow' || suite === 'replay' ? 1 : 2));
const concurrency = Number(process.env.GOAL_CONCURRENCY ?? 2);
if (![repeats, concurrency].every(n => Number.isInteger(n) && n >= 1 && n <= 10)) throw new Error('Invalid count');
const names = Object.keys(suite === 'flow' ? scenarios : writingCases);
const jobs = Array.from({ length: repeats }, (_, n) => names.flatMap((scenario, j) =>
  (suite === 'summary' ? ['compact'] : ['full', 'compact']).map((_, k, all) => ({
    scenario, variant: all[(n + j + k) % all.length], repeat: n + 1,
  })))).flat();
const header = { series, suite, implementation: 'production', model: metadata.model, fingerprint: metadata.fingerprint };
console.log({ suite, model: metadata.model, dir, count: jobs.length });
let errors = 0;
async function run() {
  for (let job; (job = jobs.shift());) {
    const { scenario, variant, repeat } = job;
    const key = [suite, scenario, variant, repeat].join('-');
    const path = resolve(dir, key + '.json');
    if (existsSync(path)) {
      const done = JSON.parse(readFileSync(path, 'utf8'));
      if (done.implementation !== header.implementation || done.fingerprint !== header.fingerprint) {
        throw new Error('Cannot mix experimental results or profiles');
      }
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
