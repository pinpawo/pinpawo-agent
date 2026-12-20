import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { cases, openings, switches } from './cases';
import { runCase, variants } from './trial';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const report = process.argv.indexOf('--report');
if (report !== -1) {
  const dir = resolve(process.argv[report + 1]);
  type Row = Awaited<ReturnType<typeof runCase>> & { scenario: string; variant: string };
  const rows: Row[] = [];
  let ungraded = 0;
  for (const name of readdirSync(dir).filter(file => file.endsWith('.json'))) {
    const row = JSON.parse(readFileSync(resolve(dir, name), 'utf8'));
    if (row.error) ungraded++;
    else rows.push(row);
  }
  if (!rows.length) throw new Error('No scored trials');
  const summarize = (group: string, trials: Row[]) => {
    // Preserve full-case failures. Only attribute a missed continuation to the
    // last turn if the preceding effects actually took place as requested.
    const ready = trials.filter(r => r.turns.length > 1 && r.turns.slice(0, -1).every(t => !t.execution.length));
    const completed = ready.filter(r => !r.turns.at(-1)!.execution.length);
    return {
      group, scored: trials.length, executed: trials.filter(r => r.executed).length,
      withCodes: trials.filter(r => r.executed && r.reported).length,
      ready: ready.length, continued: completed.length,
      finalWithCodes: completed.filter(r => !r.turns.at(-1)!.reporting.length).length,
      noFinalIssue: ready.filter(r => !r.turns.at(-1)!.issued.length).length,
      outsideScope: ready.filter(r => r.turns.at(-1)!.execution.includes('outside-scope')).length,
    };
  };
  console.table([summarize('all', rows), ...(['scenario', 'variant'] as const).flatMap(key =>
    [...new Set(rows.map(r => r[key]))].map(name => summarize(name, rows.filter(r => r[key] === name))))]);
  const turns = rows.flatMap(r => r.turns);
  const batches = new Map<string, number>();
  for (const call of turns.flatMap(t => t.calls).filter(c => c.rejectedBatch)) {
    const label = call.tools.slice().sort().join(' + ');
    batches.set(label, (batches.get(label) ?? 0) + 1);
  }
  console.log({ ungraded, stopped: turns.filter(t => t.stopped).length, rejected: Object.fromEntries(batches) });
  process.exit(0);
}

function selection(value: string | undefined, allowed: string[]) {
  const items = value?.split(',') ?? allowed;
  if (items.some(s => !allowed.includes(s)) || new Set(items).size !== items.length) throw new Error('Invalid selection');
  return items;
}
const suite = process.argv.includes('--openings') ? 'openings' : process.argv.includes('--switches') ? 'switches' : 'main';
const { selected, pairBy } = {
  main: { selected: cases, pairBy: null },
  openings: { selected: openings, pairBy: 'opening' },
  switches: { selected: switches, pairBy: 'switch' },
}[suite];
const scenarios = selection(process.env.EVAL_CASES, Object.keys(selected));
const arms = selection(process.env.CURRENT_WORK_VARIANTS, suite === 'openings' ? ['short'] : variants);
const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 1);
const concurrency = Number(process.env.CURRENT_WORK_CONCURRENCY ?? 4);
if (![repeats, concurrency].every(n => Number.isInteger(n) && n > 0 && n <= 10)) throw new Error('Invalid count');
if (process.argv.includes('--list')) {
  console.log({ scenarios, arms });
  process.exit(0);
}
const { model, metadata } = createDecisionEvalModel({
  profileId: process.env.PROMPT_EVAL_PROFILE_ID ?? 'deepseek-v4-flash-wasu', role: 'subject',
});
const series = process.env.CURRENT_WORK_SEED ?? randomUUID();
const dir = resolve('.eval-results/current-work-' + randomUUID());
mkdirSync(dir, { recursive: true, mode: 0o700 });
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const header = { suite, revision, model: metadata.model, fingerprint: metadata.fingerprint, series, repeats, scenarios, arms };
console.log(JSON.stringify({ ...header, dir }));
const jobs = Array.from({ length: repeats }, (_, n) => scenarios.flatMap((scenario, i) =>
  arms.map((_, k) => ({ scenario, variant: arms[(n + i + k) % arms.length], repeat: n + 1 })))).flat();
let scored = 0, passed = 0, errors = 0;
async function run() {
  for (let job; (job = jobs.shift());) {
    const { scenario, variant, repeat } = job;
    const key = [scenario, variant, repeat].join('-');
    let result;
    try {
      const seed = [series, pairBy ?? scenario, repeat].join('/');
      result = await runCase(selected[scenario], variant, seed, model);
      scored++;
      if (result.executed && result.reported) passed++;
      console.log(key, ...result.turns.map(t => [...t.execution, ...t.reporting].join(',') || 'ok'));
    } catch (error) {
      // Never write provider errors, serialized requests or profile secrets.
      result = { error: error instanceof Error ? error.name : 'UnknownError' };
      console.error(key, result.error);
      errors++;
    }
    writeFileSync(resolve(dir, key + '.json'), JSON.stringify({ ...header, ...job, ...result }), { mode: 0o600 });
  }
}
await Promise.all(Array.from({ length: concurrency }, run));
console.log({ scored, passed, errors });
process.exitCode = errors ? 2 : passed < scored ? 1 : 0;
