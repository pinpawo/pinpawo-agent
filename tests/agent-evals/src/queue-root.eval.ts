import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { goalScenario, queueGoalCases } from './queue-goal';
import { queueRootCases, runQueueRoot } from './queue-root';
import { scenarioFor } from './queue-root-cases';
import { createDecisionEvalModel } from './scripts/decision-eval-model';

const { values } = parseArgs({ options: { list: { type: 'boolean' } } });
const goalOnly = process.argv[1].endsWith('queue-goal.eval.ts');
// "compressed" in the Root suite stops after a delivery. The goal suite
// compresses a long conversation after the item has already been marked done.
const goals = [...queueGoalCases, 'afterNotice'];
const defaults = goalOnly ? goals : [...new Set([
  ...queueRootCases.main, ...queueRootCases.batch, ...goals.map(s => s === 'compressed' ? 'compressedLong' : s),
])];
// The combined live Entry + Supervisor experiment is opt-in.
const available = goalOnly ? defaults : [...defaults, 'switchContinue', 'pauseAndReturn'];
if (values.list) {
  console.log(JSON.stringify(available));
  process.exit(0);
}

const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 3);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('Expected 1–10 repeats.');
const selected = new Set(process.env.EVAL_CASES?.split(',').map(s => s.trim()) ?? defaults);
const cases = available.filter(s => selected.has(s));
if (!cases.length || cases.length !== selected.size) throw new Error('Unknown scenario. Use --list.');

const profileId = process.env.PROMPT_EVAL_PROFILE_ID ?? 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
const { model: modelName, temperature, fingerprint, reasoningEffort } = metadata;
const createdAt = new Date().toISOString();
const parent = goalOnly ? process.env.QUEUE_GOAL_OUTPUT_DIR : process.env.QUEUE_ROOT_OUTPUT_DIR;
const dir = resolve(parent ?? '.eval-results/queue-root-' + createdAt.replace(/[:.]/g, '-'));
mkdirSync(dir, { recursive: true });
const path = join(dir, 'report.json');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const hash = createHash('sha256');
for (const file of readdirSync(new URL('.', import.meta.url)).sort()) {
  if (/^queue-(root|goal).*\.ts$/.test(file) && !file.endsWith('.test.ts')) {
    hash.update(file).update(readFileSync(new URL(file, import.meta.url)));
  }
}
const series = process.env.QUEUE_EVAL_SEED ?? randomUUID();
const header = { createdAt, revision, harnessHash: hash.digest('hex'), cases, repeats, series,
  subject: { model: modelName, temperature, fingerprint, reasoningEffort } };
console.log(JSON.stringify({ event: 'start', ...header, path }));

async function trial(scenario: string, repeat: number) {
  // Match the exact requests, contingent notices and synthetic credentials
  // across revisions. Model responses and real compaction run independently.
  const seed = String(repeat % 2) + createHash('sha256').update(JSON.stringify([series, scenario, repeat])).digest('hex');
  const identity = { scenario, repeat, seed };
  const spec = scenario === 'compressedLong' ? goalScenario('compressed', seed)
    : goals.includes(scenario) && (goalOnly || scenario !== 'compressed') ? goalScenario(scenario, seed)
    : scenarioFor(scenario, seed);
  const start = Date.now();
  try {
    const result = await runQueueRoot({ scenario: spec, seed, model, observe: model });
    return { ...result, ...identity, durationMs: Date.now() - start };
  } catch (error) {
    // Provider exceptions may contain private headers and request bodies.
    return { ...identity, passed: null, error: error instanceof Error ? error.name : 'UnknownError',
      durationMs: Date.now() - start };
  }
}

const results: Awaited<ReturnType<typeof trial>>[] = [];
function summarize(scenario?: string) {
  const rows = results.filter(row => !scenario || row.scenario === scenario);
  const valid = rows.flatMap(row => row.passed !== null ? [row] : []);
  const counts: Record<string, number> = {};
  for (const row of valid) for (const key of row.failures) counts[key] = (counts[key] ?? 0) + 1;
  return { scenario, total: rows.length, errors: rows.length - valid.length, valid: valid.length,
    passed: valid.filter(row => row.passed).length, counts,
    executionPassed: valid.filter(row => row.failures.every(key => key === 'report')).length,
    modelCalls: valid.reduce((n, row) => n + row.modelCalls, 0) };
}

function save() {
  const summary = summarize();
  const byScenario = cases.map(summarize);
  writeFileSync(path + '.tmp', JSON.stringify({ ...header, summary, byScenario, results }, null, 2) + '\n');
  renameSync(path + '.tmp', path);
  return summary;
}

const jobs = Array.from({ length: repeats }, (_, i) =>
  cases.map(scenario => ({ scenario, repeat: i + 1 }))).flat();
async function runJobs() {
  for (let job; (job = jobs.shift());) {
    const row = await trial(job.scenario, job.repeat);
    results.push(row);
    save();
    console.log(JSON.stringify({ ...job, outcome: row.passed === null ? row.error : row.failures }));
  }
}

await Promise.all(Array.from({ length: 5 }, runJobs));
console.log(JSON.stringify(save()));
process.exitCode = results.some(row => row.passed === null) ? 2 : results.some(row => !row.passed) ? 1 : 0;
