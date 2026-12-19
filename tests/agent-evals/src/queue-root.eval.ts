import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { queueRootCases, runQueueRoot } from './queue-root';
import { createDecisionEvalModel } from './scripts/decision-eval-model';

const arms = { main: ['baseline', 'guard'], batch: ['guard', 'serial'], scope: ['guard', 'narrow'] } as const;
type Group = keyof typeof arms;
type Arm = typeof arms[Group][number];
const groups = Object.keys(arms) as Group[];
const { values } = parseArgs({ options: { list: { type: 'boolean' } } });
if (values.list) {
  console.log(JSON.stringify(queueRootCases));
  process.exit(0);
}

const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 3);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('Expected 1–10 repeats.');
const all = groups.flatMap(group => queueRootCases[group].map(scenario => ({ group, scenario })));
const selected = new Set(process.env.EVAL_CASES?.split(',').map(s => s.trim()) ?? all.map(c => c.scenario));
const cases = all.filter(c => selected.has(c.scenario));
if (!cases.length || cases.length !== selected.size) throw new Error('Unknown scenario. Use --list.');

const profileId = process.env.PROMPT_EVAL_PROFILE_ID ?? 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
const { model: modelName, temperature, fingerprint, reasoningEffort } = metadata;
const createdAt = new Date().toISOString();
const dir = resolve(process.env.QUEUE_ROOT_OUTPUT_DIR ?? '.eval-results/queue-root-' + createdAt.replace(/[:.]/g, '-'));
mkdirSync(dir, { recursive: true });
const path = join(dir, 'report.json');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const hash = createHash('sha256');
for (const file of readdirSync(new URL('.', import.meta.url)).sort()) {
  if (file.startsWith('queue-root') && file.endsWith('.ts') && !file.endsWith('.test.ts')) {
    hash.update(file).update(readFileSync(new URL(file, import.meta.url)));
  }
}
const header = { createdAt, revision, harnessHash: hash.digest('hex'), cases, arms, repeats,
  subject: { model: modelName, temperature, fingerprint, reasoningEffort } };
console.log(JSON.stringify({ event: 'start', ...header, path }));

async function trial(group: Group, scenario: string, repeat: number, arm: Arm, seed: string) {
  const identity = { group, scenario, repeat, arm, seed };
  const start = Date.now();
  try {
    const result = await runQueueRoot({ scenario, arm, seed, model });
    return { ...result, ...identity, durationMs: Date.now() - start };
  } catch (error) {
    // Provider exceptions can contain private headers and request bodies.
    return { ...identity, passed: null, error: error instanceof Error ? error.name : 'UnknownError',
      durationMs: Date.now() - start };
  }
}

const results: (Awaited<ReturnType<typeof trial>> & { paired: boolean })[] = [];
function save() {
  const summary = groups.flatMap(group => arms[group].map(arm => {
    const rows = results.filter(row => row.group === group && row.arm === arm);
    const paired = rows.flatMap(row => row.paired && row.passed !== null ? [row] : []);
    const counts: Record<string, number> = {};
    const batches = { mixed: 0, delegations: 0, other: 0 };
    for (const row of paired) {
      for (const key of row.failures) counts[key] = (counts[key] ?? 0) + 1;
      batches.mixed += row.batches.mixed;
      batches.delegations += row.batches.delegations;
      batches.other += row.batches.other;
    }
    return { group, arm, total: rows.length, errors: rows.filter(row => row.passed === null).length,
      paired: paired.length, passed: paired.filter(row => row.passed).length, counts, batches,
      executionPassed: paired.filter(row => row.failures.every(k =>
        ['extraPending', 'missingPending', 'report'].includes(k))).length,
      statePassed: paired.filter(row => row.failures.every(k => k === 'report')).length,
      withBatch: paired.filter(row => Object.values(row.batches).some(n => n > 0)).length,
      modelCalls: paired.reduce((n, row) => n + row.modelCalls, 0) };
  })).filter(row => row.total);
  writeFileSync(path + '.tmp', JSON.stringify({ ...header, summary, results }, null, 2) + '\n');
  renameSync(path + '.tmp', path);
  return summary;
}

const jobs = Array.from({ length: repeats }, (_, i) =>
  cases.map(({ group, scenario }, j) => ({ group, scenario, repeat: i + 1, reverse: (i + j) % 2 }))).flat();
async function runPairs() {
  for (let job; (job = jobs.shift());) {
    const { group, scenario, repeat, reverse } = job;
    const seed = randomUUID();
    const order = [...arms[group]];
    if (reverse) order.reverse();
    const rows = await Promise.all(order.map(arm => trial(group, scenario, repeat, arm, seed)));
    const paired = rows.every(row => row.passed !== null);
    results.push(...rows.map(row => ({ ...row, paired })));
    save();
    console.log(JSON.stringify({ group, scenario, repeat, paired,
      outcome: rows.map(row => [row.arm, row.passed === null ? row.error : row.failures]) }));
  }
}

await Promise.all([runPairs(), runPairs(), runPairs()]);
console.log(JSON.stringify(save()));
process.exitCode = results.some(row => !row.paired) ? 2 : results.some(row => !row.passed) ? 1 : 0;
