import './query-root-hooks';
import type { Trial } from './query-root-tools';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RootBudget } from './stage';
import { createHash } from 'node:crypto';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const { trial } = await import('./query-root-tools');
const { verifyPrompts } = await import('./pet-prompts');
const { resolveLlmGenerationReserveTokens } = await import('../../../../services/host/src/config/llmModelPresets');
const { createDecisionEvalModel, readResolvedProfile } = await import('../scripts/decision-eval-model');
const { runPetRoot, scenarios } = await import('./pet-root');
const { petHostContext } = await import('./pet-host');
const context = await petHostContext();
const { traceSample } = await import('./trace');
const { events } = await import('./worker-crossing');

const [, , tag, repeats = '5'] = process.argv;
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
const dir = join('.eval-results', 'query-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const arms = ['A', 'B'] as const;
const queue = Array.from({ length: +repeats }, (_, i) => scenarios.flatMap((scenario, k) =>
  arms.map((_, j) => {
    const arm = arms[(i + j + k) % arms.length];
    return { scenario, arm, i, key: [scenario, i, arm].join('-') };
  }))).flat();

const fingerprint = createHash('sha256').update(JSON.stringify(context));
for (const source of ['pet-root.ts', 'pet-prompts.ts', 'fixture.ts', 'query-root-tools.ts',
  '../../../../packages/pet-agent/src/agent/messages/evidence/records.ts',
  '../../../../packages/pet-agent/src/agent/messages/evidence/query.ts',
  '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/tools/queryAgentMessages.ts']) {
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
    verifyPrompts(events(dir, saved.trace), 'A', context);
    return;
  }
  const current: Trial = { arm, bindings: [] };
  const started = Date.now();
  const { trace, result } = await trial.run(current, () => traceSample(dir, key, () =>
    runPetRoot(scenario, 'pet-' + i, model, context, normal, normal)));
  assert.ok(trace);
  const counts = verifyPrompts(events(dir, trace).filter(e => 'turn' in e && e.turn === 2), 'A', context);
  assert.equal(counts.supervisor > 0, current.bindings.length > 0);
  writeFileSync(file, JSON.stringify({ ...job, model: metadata.model, inputs, profile: metadata.fingerprint,
    normal, bindings: current.bindings, ms: Date.now() - started, trace, result }), { flag: 'wx', mode: 0o600 });
  console.log(key, result.ledgerAndDetails, result.rereads, result.duplicates.length,
    current.bindings.filter(b => b.history).length, Date.now() - started);
}

console.log(metadata.model, dir, queue.length, normal);
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const job = queue.shift()!;
    try {
      await sample(job);
    } catch (error) {
      console.error(job.key, error instanceof Error ? error.name : 'Error',
        error instanceof assert.AssertionError ? error.message.slice(0, 70) : '');
      process.exitCode = 1;
    }
  }
}));
