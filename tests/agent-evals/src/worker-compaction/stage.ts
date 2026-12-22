import { randomUUID } from 'node:crypto';
import { HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../../../../packages/pet-agent/src/agent/orchestrator/controlPrimitives';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createRunSupervisorAgent } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/agent';
import type { RunSupervisorRunner } from '../../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import { Script, call } from '../queue-root-fixture';
import { trial, type Arm, type Trial } from './budget';
import { fixture, sourceCoverage } from './fixture';
import { timingCase } from './timing';

export const strategies = {
  A: '',
  B: '若同一工作仍需继续，请保留原工单与原目标，沿用上次的 briefing 原文，由 Worker 结合已有进度继续。',
  C: '若同一工作仍需继续，请保留原工单与原目标，只在下一次委派的 briefing 中根据已有进度明确剩余工作。',
  D: '若同一工作仍需继续，请根据已有进度自主编排剩余工作，可调整工单目标、计划或下一次委派的 briefing。',
};
export const scenarios = ['multi', 'revised', 'sources'] as const;
export type StageCase = typeof scenarios[number];
export const settings = { window: 20000, reserve: 9500, timeout: 240000 };
export type RootBudget = { contextWindowTokens: number; generationReserveTokens?: number;
  subagentContextWindowTokens: number; subagentGenerationReserveTokens?: number };
type StageSettings = typeof settings & { entry?: Trial['model']; budget?: RootBudget };
const note = '刚才有委派因上下文预算进入收尾。请依据实际成果判断原请求还需要什么。';

export async function runStage(arm: Arm | 'native', scenario: StageCase, seed: string, model: Trial['model'],
  worker = model, limits: StageSettings = settings) {
  const started = Date.now();
  const task = fixture(scenario === 'revised' ? 'revised' : 'multi', seed);
  const objective = task.objective + (scenario === 'sources' ? '每行还要标出对应核准记录的随货附件编号。' : '');
  const run = await runStageGraph(arm, task, objective, model, worker, limits, scenario);
  const score = task.score(run.finalText);
  const linked = sourceCoverage(task, score.effects, run.finalText);
  return { seed, objective, ...score, linked, passed: score.passed && (scenario !== 'sources' || linked === task.active.length),
    ...run, elapsedMs: Date.now() - started };
}

export async function runStageGraph(arm: Arm | 'native', task: ReturnType<typeof fixture>, objective: string,
  model: Trial['model'], worker: Trial['model'], limits: StageSettings, scenario: StageCase,
  prepare?: (trial: Trial, live: RunSupervisorRunner) => RunSupervisorRunner) {
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'freight', description: '冷链随货记录和登记', tools: task.tools.map(tool => ({ tool })) }],
    capabilities: [{ name: 'general', description: '核对冷链随货记录，办理登记并反馈明细。', uses: ['freight'],
      instructions: defineInstructionDocument({ content: '依据实际随货记录办理用户要求的业务，并如实报告结果。' }) }],
  });
  const stage = { handoffs: [] as string[], compacted: [] as string[] };
  const { brief, template } = timingCase('C', scenario);
  // The original budget adapter calls native handoff A and in-place compaction B.
  // Here in-place compaction is the control. B/C/D all use native handoff.
  const experiment: Trial = { arm: arm === 'A' ? 'B' : 'A', model: worker, cuts: [], workers: [],
    thresholds: 0, finalCalls: 0, tasks: [], stops: [], carry: 'plain', includeInherited: 'both',
    brief, summaryPrompt: template, stage };
  const live = createRunSupervisorAgent({ model });
  const supervisor = prepare ? prepare(experiment, live) : live;
  let seen = 0;
  const graph = createOrchestratorGraph({
    // In the production comparison, neither arm receives an experimental hint.
    runSupervisorRunner: arm === 'native' ? supervisor : {
      invoke(input, config) {
        const returning = input.mode === 'boundary' && stage.handoffs.length > seen;
        seen = stage.handoffs.length;
        const hint = { source: 'stage-eval', instruction: note + strategies[arm] };
        return supervisor.invoke(returning ? { ...input, hint } : input, config);
      },
    },
    models: { answer: limits.entry ?? new Script([call('delegate_once', { objective })]), act: model, subagent: worker },
    checkpoint: new MemorySaver(), subagentContextWindowTokens: limits.window,
    subagentGenerationReserveTokens: limits.reserve,
    ...limits.budget,
  });
  const config = { configurable: { thread_id: randomUUID(), registry },
    recursionLimit: ORCHESTRATOR_RECURSION_LIMIT, signal: AbortSignal.timeout(limits.timeout) };
  const state = await trial.run(experiment, () => graph.invoke(
    buildOrchestratorRunInput([new HumanMessage(objective)]), config,
  )).catch(error => {
    if (config.signal.aborted || error instanceof Error && error.name === 'GraphRecursionError') return null;
    throw error;
  });
  const history = state ?? (await graph.getState({ configurable: config.configurable })).values;
  const executions = readCapabilityExecutions(history.messages).map(({ execution, result }) => ({
    id: execution.delegationId, item: execution.workItemId, task: execution.task, briefing: execution.briefing,
    status: result.status, delivery: result.delivery?.text,
  }));
  const finalText = state?.messages.at(-1)?.text ?? '';
  return { finalText, executions, thresholds: stage.handoffs, compacted: stage.compacted, cuts: experiment.cuts.length,
    owners: Object.fromEntries(task.toolOwners), stops: experiment.stops,
    interrupted: !state };
}
