import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { evaluateDelegateOnce, onceCases } from './delegate-once';
import { replayCases, replayDelegateOnce } from './delegate-once-replay';
import { buildDelegateOnceHistory } from './delegate-once-history';
import { groups } from './delegate-once-views';
import { createDecisionEvalModel, readResolvedProfile } from './scripts/decision-eval-model';

type Trial = Awaited<ReturnType<typeof evaluateDelegateOnce>>;

async function runLive(matrix: boolean) {
  const repeats = Number(process.env.PROMPT_EVAL_REPEATS ?? 1);
  const selected = new Set(process.env.EVAL_CASES?.split(',').map(value => value.trim()) ?? onceCases);
  const scenarios = onceCases.filter(name => selected.has(name));
  if (!scenarios.length || scenarios.length !== selected.size) throw new Error(`EVAL_CASES must select from ${onceCases.join(', ')}`);
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) throw new Error('PROMPT_EVAL_REPEATS must be 1–10.');

  const configPath = process.env.PROMPT_EVAL_CONFIG_PATH ?? join(homedir(), '.pinpawo', 'config.json');
  const profileId = process.env.PROMPT_EVAL_PROFILE_ID
    ?? (JSON.parse(readFileSync(configPath, 'utf8')) as { models: { defaultProfileId: string } }).models.defaultProfileId;
  const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
  const { config } = readResolvedProfile(profileId, process.env);
  const options = config.protocol === 'anthropic-compatible'
    ? { entryAnswerToolOptions: { tool_choice: { type: 'auto', disable_parallel_tool_use: true } } } : {};
  console.log(JSON.stringify({ suite: 'delegate-once', version: 4, mode: matrix ? 'matrix' : 'live', profileId, model: metadata.model,
    fingerprint: metadata.fingerprint, temperature: metadata.temperature, scenarios, repeats }));

  const planHistory = scenarios.includes('plan-history') ? await buildDelegateOnceHistory() : undefined;
  const rows = [];
  for (const scenario of scenarios) {
    for (let repeat = 1; repeat <= repeats; repeat++) {
      const code = `LOT-${randomUUID().slice(0, 8).toUpperCase()}`;
      const batch = await Promise.all((matrix ? groups : ['D'] as const).map(async group => ({
        repeat, group, ...await evaluateDelegateOnce(model, scenario, { ...options, planHistory, code, group }),
      })));
      for (const result of batch) console.log(JSON.stringify(result));
      rows.push(...batch);
    }
  }
  if (matrix) for (const group of groups) {
    console.log(JSON.stringify({ summary: group, ...summarize(rows.filter(row => row.group === group)) }));
  }
  return rows;
}

async function runReplay() {
  console.log(JSON.stringify({ suite: 'delegate-once', version: 4, mode: 'replay', scenarios: replayCases }));
  const rows = await Promise.all(replayCases.map(replayDelegateOnce));
  for (const row of rows) console.log(JSON.stringify(row));
  return rows;
}

function summarize(rows: Trial[]) {
  const scored = rows.filter(row => row.passed !== null);
  const natural = scored.filter(row => !row.injected);
  const recovery = scored.filter(row => row.scenario === 'recovery');
  const reached = scored.filter(row => row.turns.some(turn => turn.stage === 'supervisor-entry' || turn.stage === 'supervisor-boundary'));
  return {
    total: rows.length, scored: scored.length, passed: scored.filter(row => row.passed).length,
    ungraded: rows.length - scored.length,
    natural: natural.length, naturalEntryMisses: natural.filter(row => row.unbound.length).length,
    naturalRouted: natural.filter(row => 'routed' in row && row.routed).length,
    recoveryTrials: recovery.length, recovered: recovery.filter(row => 'recovered' in row && row.recovered).length,
    routed: scored.filter(row => 'routed' in row && row.routed).length,
    supervised: reached.length, earlyDispatch: reached.filter(row => 'earlyDispatch' in row && row.earlyDispatch).length,
    submittedOnly: reached.filter(row => 'submittedOnly' in row && row.submittedOnly).length,
    boundaryControlTrials: reached.filter(row => row.boundaryControls.length).length,
  };
}

const [mode, ...rest] = process.argv.slice(2);
if (rest.length || (mode !== undefined && mode !== '--replay' && mode !== '--matrix')) {
  throw new Error('Expected --replay, --matrix or no arguments.');
}
const summary = summarize(mode === '--replay' ? await runReplay() : await runLive(mode === '--matrix'));
console.log(JSON.stringify(summary));
process.exitCode = summary.ungraded ? 2 : summary.passed === summary.scored ? 0 : 1;
