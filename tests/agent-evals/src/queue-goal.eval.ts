import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createGoalTrial, queueGoalCases } from './queue-goal';
import { createDecisionEvalModel } from './scripts/decision-eval-model';

const { values } = parseArgs({ options: { list: { type: 'boolean' }, production: { type: 'boolean' } } });
const arms = values.production ? ['production'] as const : ['A', 'B', 'C'] as const;
type Arm = typeof arms[number];
const available = [...queueGoalCases, 'afterNotice'];
if (values.list) {
  console.log(JSON.stringify(available));
  process.exit(0);
}

const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 3);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('Expected 1–10 repeats.');
const selected = new Set(process.env.EVAL_CASES?.split(',').map(s => s.trim()) ?? queueGoalCases);
const cases = available.filter(name => selected.has(name));
if (!cases.length || cases.length !== selected.size) throw new Error('Unknown scenario. Use --list.');

const profileId = process.env.PROMPT_EVAL_PROFILE_ID ?? 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
const { model: modelName, temperature, fingerprint, reasoningEffort } = metadata;
const createdAt = new Date().toISOString();
const dir = resolve(process.env.QUEUE_GOAL_OUTPUT_DIR ?? '.eval-results/queue-goal-' + createdAt.replace(/[:.]/g, '-'));
mkdirSync(dir, { recursive: true });
const path = join(dir, 'report.json');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const hash = createHash('sha256');
for (const file of readdirSync(new URL('.', import.meta.url)).sort()) {
  if ((file.startsWith('queue-goal') || file.startsWith('queue-root')) && file.endsWith('.ts')
    && !file.endsWith('.test.ts') && file !== 'queue-root.eval.ts') {
    hash.update(file).update(readFileSync(new URL(file, import.meta.url)));
  }
}
const header = { createdAt, revision, harnessHash: hash.digest('hex'), cases, arms, repeats,
  subject: { model: modelName, temperature, fingerprint, reasoningEffort } };
console.log(JSON.stringify({ event: 'start', ...header, path }));

async function trial(run: Promise<Awaited<ReturnType<typeof createGoalTrial>>>,
  scenario: string, repeat: number, arm: Arm, seed: string) {
  const identity = { scenario, repeat, arm, seed };
  const start = Date.now();
  try {
    const invoke = await run;
    const result = await invoke(arm);
    return { ...result, ...identity, durationMs: Date.now() - start };
  } catch (error) {
    // Provider exceptions can contain private headers and request bodies.
    return { ...identity, passed: null, error: error instanceof Error ? error.name : 'UnknownError',
      durationMs: Date.now() - start };
  }
}

const results: (Awaited<ReturnType<typeof trial>> & { paired: boolean })[] = [];
function summarize(scenario?: string) {
  return arms.map(arm => {
    const rows = results.filter(row => row.arm === arm && (!scenario || row.scenario === scenario));
    const paired = rows.flatMap(row => row.paired && row.passed !== null ? [row] : []);
    const counts: Record<string, number> = {};
    for (const row of paired) for (const key of row.failures) counts[key] = (counts[key] ?? 0) + 1;
    return { scenario, arm, total: rows.length, errors: rows.filter(row => row.passed === null).length,
      paired: paired.length, passed: paired.filter(row => row.passed).length, counts,
      executionPassed: paired.filter(row => row.failures.every(k => k === 'report')).length,
      modelCalls: paired.reduce((n, row) => n + row.modelCalls, 0) };
  }).filter(row => row.total);
}

function save() {
  const summary = summarize();
  const byScenario = cases.flatMap(name => summarize(name));
  writeFileSync(path + '.tmp', JSON.stringify({ ...header, summary, byScenario, results }, null, 2) + '\n');
  renameSync(path + '.tmp', path);
  return summary;
}

const jobs = Array.from({ length: repeats }, (_, i) =>
  cases.map((scenario, j) => ({ scenario, repeat: i + 1, offset: (i + j) % arms.length }))).flat();
async function runJobs() {
  for (let job; (job = jobs.shift());) {
    const { scenario, repeat, offset } = job;
    const seed = String(repeat % 2) + randomUUID().slice(1);
    const order = [...arms.slice(offset), ...arms.slice(0, offset)];
    // A failed setup or arm excludes the entire group.
    const run = Promise.resolve().then(() => createGoalTrial({ scenario, seed, model }));
    const rows = await Promise.all(order.map(arm => trial(run, scenario, repeat, arm, seed)));
    const paired = rows.every(row => row.passed !== null);
    results.push(...rows.map(row => ({ ...row, paired })));
    save();
    console.log(JSON.stringify({ scenario, repeat, paired,
      outcome: rows.map(row => [row.arm, row.passed === null ? row.error : row.failures]) }));
  }
}

await Promise.all([runJobs(), runJobs(), runJobs()]);
console.log(JSON.stringify(save()));
process.exitCode = results.some(row => !row.paired) ? 2 : results.some(row => !row.passed) ? 1 : 0;
