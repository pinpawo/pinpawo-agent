// One isolated process per arm. The graph, including Entry and routing, runs
// unscripted. Use the same tag to resume missing jobs after provider errors.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageLane } from '../../../../packages/pet-agent/src/agent/messages';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../../../../packages/pet-agent/src/agent/orchestrator/controlPrimitives';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { resolveLlmGenerationReserveTokens } from '../../../../services/host/src/config/llmModelPresets';
import { readResolvedProfile } from '../scripts/decision-eval-model';
import { petHostContext } from '../worker-compaction/pet-host';
import { traceSample } from '../worker-compaction/trace';
import { profileId, subject } from './subject';
import { suites, workspace } from './suite';
import type { Scenario } from './types';

process.env.LANGSMITH_TRACING = process.env.LANGCHAIN_TRACING_V2 = 'false';
const [, , tag, repeats = '1', suite = 'all'] = process.argv;
assert.ok(suite === 'all' || suite === 'basic' || suite === 'extended');
const tasks = suites[suite];
const batchLane = process.env.BATCH_LANE;
const arm = batchLane ?? process.env.PROGRESS_ARM;
const noteLane = process.env.NOTE_LANE;
const evidence = batchLane ?? noteLane;
if (batchLane) assert.equal(profileId, 'deepseek-v4-flash');
const parallel = Number(process.env.EVAL_CONCURRENCY ?? 1);
assert.ok(arm && /^[ABCD]$/.test(arm));
const loader = evidence ? 'evidence-lane' : 'worker-progress';
if (noteLane) assert.equal(arm, noteLane);
assert.ok(process.execArgv.some(name => name.endsWith('/' + loader + '/install.ts')));
assert.match(tag ?? '', /^[a-z0-9_-]+$/i);
assert.ok(Number.isSafeInteger(+repeats) && +repeats > 0 && Number.isSafeInteger(parallel) && parallel > 0);
const { model, metadata, output } = subject();
const { config } = readResolvedProfile(profileId, process.env);
assert.equal(config.modelProfileFingerprint, metadata.fingerprint);
assert.ok(config.contextWindowTokens);
const reserve = resolveLlmGenerationReserveTokens(config);
const budget = {
  contextWindowTokens: config.contextWindowTokens, generationReserveTokens: reserve,
  subagentContextWindowTokens: config.subagentContextWindowTokens ?? config.contextWindowTokens,
  subagentGenerationReserveTokens: reserve,
};
const context = await petHostContext();
const hash = createHash('sha256').update(JSON.stringify(context));
const adapter = evidence ? ['../evidence-lane/install', '../evidence-lane/notes', '../evidence-lane/publication']
  : ['install', 'progress'];
if (batchLane) adapter.push('../evidence-lane/batches');
for (const file of ['live', ...adapter, 'subject', 'suite', 'code', 'research', 'development', 'investigation']) {
  hash.update(readFileSync(new URL('./' + file + '.ts', import.meta.url)));
}
const inputs = hash.digest('hex');
const dir = join('.eval-results', 'progress-' + tag);
mkdirSync(dir, { recursive: true, mode: 0o700 });

async function run(task: Scenario) {
  const { registry, outcome } = workspace(task);
  const graph = createOrchestratorGraph({
    checkpoint: new MemorySaver(), ...budget, models: { answer: model, act: model, subagent: model },
  });
  const configurable = { thread_id: randomUUID(), registry };
  const signal = AbortSignal.timeout(240_000);
  const state = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(task.request)]),
    { context, configurable, signal, recursionLimit: ORCHESTRATOR_RECURSION_LIMIT }).catch(error => {
    if (signal.aborted || error instanceof Error && error.name === 'GraphRecursionError') return null;
    throw error;
  });
  const history = state ?? (await graph.getState({ configurable })).values;
  const executions = readCapabilityExecutions(history.messages).map(({ execution, result }) => ({
    ...execution, status: result.status, delivery: result.delivery?.text,
  }));
  const published = evidence && (history.messages as BaseMessage[]).filter(m => getAgentMessageLane(m) === 'evidence')
    .map(m => JSON.parse(m.text));
  return { ...(evidence && { published }), executions, finalText: state?.messages.at(-1)?.text ?? '',
    interrupted: !state, outcome: outcome?.() };
}

const queue = Array.from({ length: +repeats }, (_, i) =>
  tasks.map(task => ({ task, i, key: [task.id, i, arm].join('-') }))).flat();
console.log(metadata.model, arm, dir, queue.length, budget, { output });
await Promise.all(Array.from({ length: parallel }, async () => {
  while (queue.length) {
    const { task, key, i } = queue.shift()!;
    try {
      const file = join(dir, key + '.json');
      const spec: Record<string, unknown> = { key, arm, ...(noteLane && { noteLane }), ...(batchLane && { batchLane }), i, task: task.id,
        inputs, model: metadata.model, profile: metadata.fingerprint, output, budget };
      if (!existsSync(file)) {
        const start = Date.now();
        const { result, trace } = await traceSample(dir, key, () => run(task));
        assert.ok(trace);
        writeFileSync(file, JSON.stringify({ spec, trace, result, ms: Date.now() - start }), { flag: 'wx', mode: 0o600 });
      }
      const row = JSON.parse(readFileSync(file, 'utf8'));
      assert.deepEqual(row.spec, spec);
      console.log(key, row.ms, row.result.executions.length, row.result.interrupted);
    } catch (error) {
      console.error(key, error instanceof Error ? error.name : 'Error');
      process.exitCode = 1;
    }
  }
}));
