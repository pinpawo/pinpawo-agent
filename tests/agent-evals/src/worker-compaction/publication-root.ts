import './publication-hooks';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RootBudget } from './stage';
import type { Receipt } from './publication';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const { withPublication } = await import('./publication-tools');
const { candidates, choose } = await import('./publication');
const { resolveLlmGenerationReserveTokens } = await import('../../../../services/host/src/config/llmModelPresets');
const { createDecisionEvalModel, readResolvedProfile } = await import('../scripts/decision-eval-model');
const { runPetRoot, scenarios } = await import('./pet-root');
const { runStress } = await import('./publication-stress');
const { petHostContext } = await import('./pet-host');
const { traceSample } = await import('./trace');
const { events } = await import('./worker-crossing');
const { verifyPrompts } = await import('./pet-prompts');
const context = await petHostContext();

const [, , tag, repeats = '3'] = process.argv;
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 6);
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isInteger(+repeats) && +repeats > 0 && Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
const profileId = 'deepseek-v4-flash-wasu';
const { model, metadata } = createDecisionEvalModel({ profileId, role: 'subject' });
const { config } = readResolvedProfile(profileId, process.env);
assert.equal(metadata.model, 'deepseek-v4.1-flash');
assert.equal(config.modelProfileFingerprint, metadata.fingerprint);
assert.ok(config.contextWindowTokens);
const reserve = resolveLlmGenerationReserveTokens(config);
const normal: RootBudget = {
  contextWindowTokens: config.contextWindowTokens, generationReserveTokens: reserve,
  subagentContextWindowTokens: config.subagentContextWindowTokens ?? config.contextWindowTokens,
  subagentGenerationReserveTokens: reserve,
};
const dir = join('.eval-results', 'publication-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const arms = ['A', 'B', 'C', 'D'] as const;
const cases = ['continued', 'revised', ...scenarios] as const;
const queue = Array.from({ length: +repeats }, (_, i) => cases.flatMap((scenario, k) =>
  arms.map((_, j) => {
    const arm = arms[(i + j + k) % arms.length];
    return { scenario, arm, i, key: [scenario, i, arm].join('-') };
  }))).flat();

const fingerprint = createHash('sha256').update(JSON.stringify(context));
for (const source of ['pet-root.ts', 'fixture.ts', 'publication.ts', 'publication-tools.ts',
  'publication-stress.ts', 'publication-hooks.ts', 'publication-root.ts']) {
  fingerprint.update(readFileSync(new URL(source, import.meta.url)));
}
const inputs = fingerprint.digest('hex');
async function sample(job: typeof queue[number]) {
  const { key, arm, scenario, i } = job;
  const file = join(dir, key + '.json');
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.ok(saved.key === key && saved.profile === metadata.fingerprint && saved.inputs === inputs);
    assert.deepEqual(saved.normal, normal);
    return;
  }
  const publications: { id: string; rows: Receipt[]; selected: Receipt[]; invalid: number }[] = [];
  const started = Date.now();
  const seed = 'pet-' + i;
  const { trace, result } = await withPublication(arm, async (messages, draft, id, lane) => {
    assert.notEqual(arm, 'A');
    const rows = candidates(messages, id, lane);
    const choice = arm === 'C' ? { selected: rows, invalid: 0 } : await choose(model, messages, draft, rows);
    publications.push({ id, rows, ...choice });
    return choice.selected;
  }, () => traceSample(dir, key, async () => scenario === 'continued' || scenario === 'revised'
    ? runStress(scenario, seed, model, context, normal)
    : runPetRoot(scenario, seed, model, context, normal, normal)));
  assert.ok(trace);
  const log = events(dir, trace);
  verifyPrompts(log.filter(e => 'turn' in e && e.turn === 2 && e.role !== 'handoff'), 'A', context);
  writeFileSync(file, JSON.stringify({ ...job, model: metadata.model, inputs, profile: metadata.fingerprint,
    normal, publications, ms: Date.now() - started, trace, result }), { flag: 'wx', mode: 0o600 });
  console.log(key, result.ledgerAndDetails, result.rereads, result.duplicates.length,
    publications.map(p => p.selected.length + '/' + p.rows.length).join(','), Date.now() - started);
}

console.log(metadata.model, dir, queue.length, normal);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const job = queue.shift()!;
    try { await sample(job); } catch (e) {
      console.error(job.key, e instanceof Error ? e.name : 'Error',
        e instanceof Error ? e.stack?.split('\n').filter(line => line.trim().startsWith('at ') && line.includes('/worker-compaction/')).slice(0, 2) : '');
      process.exitCode = 1;
    }
  }
}));
