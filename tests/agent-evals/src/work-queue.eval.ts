import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createDecisionEvalModel } from './scripts/decision-eval-model';
import { runQueueTrial, scenarios } from './work-queue';
import type { Arm } from './work-queue-tools';

const arms: Arm[] = ['A', 'B', 'C'];
const all = Object.keys(scenarios);
const { values } = parseArgs({ options: { list: { type: 'boolean' } } });
if (values.list) {
  console.log(JSON.stringify(all));
  process.exit(0);
}
const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 5);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('Expected 1–10 repeats.');
const selected = new Set(process.env.EVAL_CASES?.split(',').map(s => s.trim()) ?? all);
const cases = all.filter(name => selected.has(name));
if (!cases.length || cases.length !== selected.size) throw new Error('Unknown scenario. Use --list.');

const profileId = process.env.PROMPT_EVAL_PROFILE_ID ?? 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
const { model: modelName, temperature, fingerprint, reasoningEffort } = metadata;
const createdAt = new Date().toISOString();
const dir = resolve(process.env.WORK_QUEUE_OUTPUT_DIR ?? '.eval-results/work-queue-' + createdAt.replace(/[:.]/g, '-'));
mkdirSync(dir, { recursive: true });
const path = join(dir, 'report.json');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const hash = createHash('sha256');
const prototype = '../../../packages/pet-agent/src/agent/workQueue/';
for (const file of ['work-queue.ts', 'work-queue-tools.ts', 'work-queue.eval.ts', prototype + 'queue.ts', prototype + 'tools.ts']) {
  hash.update(readFileSync(new URL(file, import.meta.url)));
}
const header = { createdAt, revision, harnessHash: hash.digest('hex'), cases, arms, repeats,
  subject: { model: modelName, temperature, fingerprint, reasoningEffort } };
console.log(JSON.stringify({ event: 'start', ...header, path }));

async function trial(scenario: string, repeat: number, arm: Arm, seed: string) {
  const identity = { scenario, repeat, arm, seed };
  const start = Date.now();
  try {
    const result = await runQueueTrial(arm, scenario, seed, model);
    return { ...identity, ...result, durationMs: Date.now() - start };
  } catch (error) {
    return { ...identity, passed: null, error: error instanceof Error ? error.name : 'UnknownError',
      durationMs: Date.now() - start };
  }
}

const results: (Awaited<ReturnType<typeof trial>> & { paired: boolean })[] = [];
function save() {
  const summary = arms.map(arm => {
    const rows = results.filter(row => row.arm === arm);
    const paired = rows.flatMap(row => row.paired && row.passed !== null ? [row] : []);
    const counts: Record<string, number> = {};
    for (const row of paired) for (const k of row.failures) counts[k] = (counts[k] ?? 0) + 1;
    const turns = paired.flatMap(row => row.observations);
    const executed = paired.filter(row => row.failures.every(k => k === 'missingPending' || k === 'extraPending'));
    return { arm, total: rows.length, errors: rows.filter(row => row.passed === null).length,
      paired: paired.length, passed: paired.filter(row => row.passed).length,
      executionPassed: executed.length,
      finalPassed: executed.filter(row => row.observations.at(-1)?.failures.length === 0).length,
      counts, modelCalls: turns.reduce((n, t) => n + t.calls.length, 0),
      toolErrors: turns.reduce((n, t) => n + t.errors.length, 0) };
  });
  writeFileSync(path, JSON.stringify({ ...header, summary, results }, null, 2) + '\n');
  return summary;
}

const batches = Array.from({ length: repeats }, (_, i) => cases.map(scenario => ({ scenario, repeat: i + 1 }))).flat();
async function runBatches() {
  for (let batch; (batch = batches.shift());) {
    const { scenario, repeat } = batch;
    const seed = randomUUID();
    const offset = (all.indexOf(scenario) + repeat - 1) % arms.length;
    const order = [...arms.slice(offset), ...arms.slice(0, offset)];
    const rows = await Promise.all(order.map(arm => trial(scenario, repeat, arm, seed)));
    const paired = rows.every(row => row.passed !== null);
    results.push(...rows.map(row => ({ ...row, paired })));
    save();
    console.log(JSON.stringify({ scenario, repeat, paired,
      outcome: rows.map(r => [r.arm, r.passed === null ? r.error : r.failures]) }));
  }
}

// Interleave conditions, with at most two independent triples in flight.
await Promise.all([runBatches(), runBatches()]);
console.log(JSON.stringify(save()));
process.exitCode = results.some(row => !row.paired) ? 2 : results.some(row => !row.passed) ? 1 : 0;
