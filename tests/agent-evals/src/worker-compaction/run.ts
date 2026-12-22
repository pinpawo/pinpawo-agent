import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation/briefing';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../../../../packages/pet-agent/src/agent/orchestrator/controlPrimitives';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import { createDecisionEvalModel } from '../scripts/decision-eval-model';
import { readLlmResultTokenUsage } from '../prompt-eval-usage';
import { Script, call } from '../queue-root-fixture';
import { isPrivateSummary, trial, type Arm, type Trial } from './budget';
import { fixture, type Scenario } from './fixture';
import { prepare, type Snapshot } from './paired';
import { summaryPrompts, type Variant } from './prompts';

const window = 8100;
export async function run(arm: Arm, scenario: Scenario, seed: string, model: Trial['model'], snapshot?: Snapshot,
  variant?: Variant, carry?: Trial['carry']) {
  const started = Date.now();
  const task = fixture(scenario, seed);
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'freight', description: '冷链随货记录和登记', tools: task.tools.map(tool => ({ tool })) }],
    capabilities: [{ name: 'general', description: '核对冷链随货记录，办理登记并反馈明细。', uses: ['freight'],
      instructions: defineInstructionDocument({ content: '依据实际随货记录办理用户要求的业务，并如实报告结果。' }) }],
  });
  const experiment: Trial = { arm, model, cuts: [], workers: [], thresholds: 0, finalCalls: 0, tasks: [], stops: [] };
  const inputs: { id: string; visible: string[]; issued: string[]; carried?: boolean }[] = [];
  if (variant) {
    assert.equal(arm, 'B');
    experiment.carry = carry;
    experiment.summaryPrompt = summaryPrompts[variant];
    experiment.onInput = (id, messages) => inputs.push({
      id, issued: [...task.toolOwners.keys()],
      ...(carry && { carried: messages.some(isPrivateSummary) }),
      visible: [...task.toolOwners.keys()].filter(receipt => messages.some(m => m.text.includes(receipt))),
    });
  }
  if (snapshot) experiment.pair = prepare(task, model, snapshot);
  const graph = createOrchestratorGraph({
    runSupervisorRunner: experiment.pair?.runner,
    models: { answer: new Script([call('delegate_once', { objective: task.objective })]), act: model, subagent: model },
    checkpoint: new MemorySaver(), subagentContextWindowTokens: window, subagentGenerationReserveTokens: 0,
  });
  const calls = new Map<string, { role: string; tokens: number }>();
  const observer = BaseCallbackHandler.fromMethods({
    handleChatModelStart(_llm, [input], id, _parent, _extra, _tags, metadata) {
      const role = metadata?.lc_source === 'summarization' ? 'summary' :
        input.some(isDelegationBriefingMessage) ? 'worker' : 'root';
      calls.set(id, { role, tokens: 0 });
    },
    handleLLMEnd(output, id) {
      const item = calls.get(id);
      if (item) item.tokens = readLlmResultTokenUsage(output)?.totalTokens ?? 0;
      if (process.env.EVAL_VERBOSE) console.log(seed, arm, calls.size, item?.role, item?.tokens);
    },
  });
  const config = { configurable: { thread_id: randomUUID(), registry }, recursionLimit: ORCHESTRATOR_RECURSION_LIMIT,
    signal: AbortSignal.timeout(240_000), callbacks: [observer] };
  const state = await trial.run(experiment, () => graph.invoke(
    buildOrchestratorRunInput([new HumanMessage(task.objective)]), config,
  )).catch(error => {
    if (config.signal.aborted || error instanceof Error && error.name === 'GraphRecursionError') return null;
    throw error;
  });
  const history = state ?? (await graph.getState({ configurable: config.configurable })).values;
  const executions = readCapabilityExecutions(history.messages).map(({ execution, result }) => ({
    id: execution.delegationId, item: execution.workItemId, status: result.status, delivery: result.delivery?.text,
  }));
  if (state) assert.equal(experiment.workers.length, executions.length, 'budget adapter must observe every delegation');
  const finalText = state?.messages.at(-1)?.text ?? '';
  const { cuts, thresholds, finalCalls, tasks, stops } = experiment;
  if (snapshot) assert.ok(snapshot.digest && cuts[0]?.summary && !experiment.pair?.replies.length);
  const usage = [...calls.values()].filter(c => c.tokens);
  return { scenario, seed, arm, window, ...task.score(finalText), finalText, executions, thresholds, finalCalls, cuts, tasks, stops,
    ...(variant && { inputs, owners: Object.fromEntries(task.toolOwners) }),
    interrupted: !state, delegations: experiment.workers.length, frozen: snapshot?.digest,
    tokens: usage.reduce((sum, c) => sum + c.tokens, 0), usage, elapsedMs: Date.now() - started };
}

export async function main() {
  const [, , label, repeat = '1', ...requested] = process.argv;
  assert.match(label ?? '', /^[a-z0-9_-]+$/i);
  const dir = resolve('.eval-results', 'worker-compaction-' + label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { model, metadata } = createDecisionEvalModel({ profileId: 'deepseek-v4-flash-wasu', role: 'subject' });
  const jobs: (() => Promise<void>)[] = [];
  const parallel = Number(process.env.EVAL_CONCURRENCY ?? 4);
  assert.ok(Number.isInteger(parallel) && parallel > 0 && parallel <= 10);
  assert.ok(Number.isInteger(+repeat) && +repeat >= 1);
  const paired = process.env.EVAL_PAIRED === '1';
  const first = Number(process.env.EVAL_START ?? 0);
  assert.ok(Number.isInteger(first) && first >= 0);
  const cases: Scenario[] = paired ? ['multi', 'revised'] : ['short', 'single', 'multi', 'revised'];
  for (const selected of requested) assert.ok(cases.includes(selected as Scenario));
  for (let i = first; i < first + Number(repeat); i++) for (const scenario of cases) {
    if (requested.length && !requested.includes(scenario)) continue;
    const arms: Arm[] = paired ? ['B', 'D'] : ['A', 'B', 'C', 'D'];
    const snapshot: Snapshot | undefined = paired ? {} : undefined;
    for (const arm of arms.slice(i % arms.length).concat(arms.slice(0, i % arms.length))) {
      const name = [paired ? 'paired-' + scenario : scenario, i, arm].join('-');
      const file = join(dir, name + '.json');
      if (existsSync(file)) {
        const prior = JSON.parse(readFileSync(file, 'utf8'));
        assert.equal(prior.profile, metadata.fingerprint);
        assert.equal(prior.window, window);
        if (snapshot) {
          snapshot.digest = prior.frozen;
          snapshot.summary = Promise.resolve(prior.cuts[0].summary);
        }
        continue;
      }
      jobs.push(async () => {
        try {
          const row = await run(arm, scenario, scenario + '-' + i, model, snapshot);
          writeFileSync(file, JSON.stringify({ ...row, model: metadata.model, profile: metadata.fingerprint }), { flag: 'wx', mode: 0o600 });
          console.log(name, row.passed, 'cuts', row.cuts.length, 'textOnly', row.finalCalls,
            'delegations', row.delegations, 'reads', row.reads, 'tokens', row.tokens, 'ms', row.elapsedMs);
        } catch (err) {
          console.error(name, err instanceof Error ? err.name + ' ' + err.message.slice(0, 180) : 'Unknown error');
          process.exitCode = 1;
        }
      });
    }
  }
  console.log(metadata.model, dir, jobs.length);
  await Promise.all(Array.from({ length: parallel }, async () => {
    while (jobs.length) await jobs.shift()!();
  }));
}
