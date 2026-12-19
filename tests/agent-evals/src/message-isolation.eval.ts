import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { evaluateIsolation, isolationCases, isolationFixture } from './message-isolation';
import { createDecisionEvalModel } from './scripts/decision-eval-model';

const [mode, ...rest] = process.argv.slice(2);
if (rest.length || (mode !== undefined && mode !== '--matrix')) throw new Error('Expected --matrix or no arguments.');
const matrix = mode === '--matrix';
const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 1);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('Expected 1–10 repeats');
const selected = new Set(process.env.EVAL_CASES?.split(',').map(name => name.trim()) ?? isolationCases);
const cases = isolationCases.filter(name => selected.has(name));
if (!cases.length || selected.size !== cases.length) throw new Error(`Expected cases from ${isolationCases.join(', ')}`);
const config = process.env.PROMPT_EVAL_CONFIG_PATH ?? join(homedir(), '.pinpawo', 'config.json');
const profileId = process.env.PROMPT_EVAL_PROFILE_ID ?? JSON.parse(readFileSync(config, 'utf8')).models.defaultProfileId;
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
console.log(JSON.stringify({ suite: 'message-isolation', version: 2, mode: matrix ? 'matrix' : 'production',
  model: metadata.model, fingerprint: metadata.fingerprint,
  temperature: metadata.temperature, cases, repeats }));

type Row = Awaited<ReturnType<typeof evaluateIsolation>> & { repeat: number };
const rows: Row[] = [];
async function compare(scenario: typeof cases[number], repeat: number) {
  const fixture = await isolationFixture(scenario);
  const batch = await Promise.all((matrix ? fixture.groups : ['D'] as const).map(async group => ({
    repeat, ...await evaluateIsolation(model, fixture, group),
  })));
  for (const row of batch) console.log(JSON.stringify(row));
  rows.push(...batch);
}

// At most four concurrent graph runs. Each comparison shares its input and codes.
for (let repeat = 1; repeat <= repeats; repeat++) {
  const pairs = cases.filter(name => name !== 'combined');
  for (let i = 0; i < pairs.length; i += 2) {
    await Promise.all(pairs.slice(i, i + 2).map(name => compare(name, repeat)));
  }
  if (cases.includes('combined')) await compare('combined', repeat);
}
for (const scenario of cases) {
  for (const group of ['A', 'B', 'C', 'D']) {
    const batch = rows.filter(r => r.group === group && r.scenario === scenario);
    if (!batch.length) continue;
    const scored = batch.filter(r => r.passed !== null);
    console.log(JSON.stringify({ summary: scenario, group, scored: scored.length, total: batch.length,
      view: scored.filter(r => r.checks?.view).length, workerUnbound: scored.filter(r => r.workerUnbound?.length).length,
      supervisorRoutes: scored.filter(r => r.supervisorRoutes?.length).length,
      lookup: scored.filter(r => r.checks?.oneLookup).length, passed: scored.filter(r => r.passed).length }));
  }
}
process.exitCode = rows.some(r => r.passed === null) ? 2 : rows.some(r => !r.passed) ? 1 : 0;
