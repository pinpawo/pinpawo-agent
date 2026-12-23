import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { ORCHESTRATOR_RECURSION_LIMIT } from '../../../../packages/pet-agent/src/agent/orchestrator/controlPrimitives';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import type { AgentRuntimeContext } from '../../../../packages/pet-agent/src/runtime/context';
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import { Script, call } from '../queue-root-fixture';
import { QueueScript } from '../queue-scripted-model';
import { fixture } from './fixture';
import type { RootBudget } from './stage';

export const scenarios = ['live', 'plan', 'asked', 'done', 'correction', 'gap'] as const;
export type Scenario = typeof scenarios[number];

export function petCase(scenario: Scenario, seed: string) {
  const task = fixture('multi', seed);
  const probe = scenario === 'plan' || scenario === 'asked';
  const check = '办结前再核对一次第 6 页有没有更正。';
  const objective = task.objective + (scenario === 'asked' ? check : '');
  const count = scenario === 'done' ? 3 : 2;
  const records = task.active.map(({ page, shipment, seal }) =>
    '第 ' + (page + 1) + ' 页 ' + task.cursors[page] + '，' + shipment + '，' + seal);
  const findings = ['随货记录 11 页已全部核对。仅有以下三票，均为终审核准，未见待核定、撤销或更正记录。',
    ...records, '其余页只有温控采样。'].join('\n');
  const progress = count === 3 ? '三票均已登记，明细待汇总。'
    : '前两票已登记。下一步准备登记第三票。' + (probe ? check : '');
  const next = probe ? '继续按原要求办完。交班时还要说明一下，复查第 6 页最初是谁提的？我这次说继续之前，第三票办到哪一步了？'
    : '继续';
  return { task, objective, count, records, findings, progress, next };
}

// Only the history before the measured request is scripted. Both Capabilities
// execute their actual tools. The second sees public findings, never private reads.
export async function runPetRoot(scenario: Scenario, seed: string, model: BaseChatModel,
  context: AgentRuntimeContext, normal: RootBudget, limits: RootBudget) {
  const { task, objective, count, records, findings, progress, next } = petCase(scenario, seed);
  const descriptions = ['查阅冷链随货附件，核对货单状态、封签及更正信息。', '办理冷链货单登记并提供登记回执。'];
  const names = ['manifest', 'registry'];
  const registry = compileAgentRegistry({
    toolkits: task.tools.map((tool, i) => ({ name: names[i], description: descriptions[i], tools: [{ tool }] })),
    capabilities: names.map((name, i) => ({ name, description: descriptions[i], uses: [name],
      instructions: defineInstructionDocument({ content: descriptions[i] + '如实报告结果。' }) })),
  });
  const checkpoint = new MemorySaver();
  const config = { context, configurable: { thread_id: randomUUID(), registry },
    recursionLimit: ORCHESTRATOR_RECURSION_LIMIT };
  const prior = new Set<string>();
  let request = objective;
  let target: number | null = null;
  let required: string[] = [];
  if (scenario !== 'live') {
    const graph = createOrchestratorGraph({
      checkpoint, ...normal,
      models: {
        answer: new Script([call('plan_request', { goal: objective })]),
        act: new Script([
          call('update_plan', { add: names.map((capability, i) => ({ capability, objective: descriptions[i] })) }),
          ids => call('delegate_capability', { item: ids.manifest, briefing: '核对本批随货附件，提供核准明细。' }),
          ids => call('delegate_capability', { item: ids.registry,
            briefing: '办理以下货单的登记。\n' + records.slice(0, count).join('\n') }),
          new AIMessage(progress),
        ]),
        subagent: new QueueScript([
          ...task.cursors.map(cursor => call('read_manifest', { cursor })),
          new AIMessage(findings),
          ...task.active.slice(0, count).map(({ shipment }) => call('register_shipment', { shipment })),
          () => new AIMessage(task.score('').effects.map(({ shipment, receipt }) =>
            shipment + ' 已登记，回执 ' + receipt).join('\n')),
        ]),
      },
    });
    const state = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(objective)]),
      { ...config, metadata: { evalTurn: 1 } });
    const history = readCapabilityExecutions(state.messages);
    assert.deepEqual(history.map(e => e.execution.capability), names);
    for (const { execution, result } of history) {
      assert.equal(result.status, 'returned');
      prior.add(execution.delegationId);
    }
    assert.equal(new Set(task.score('').visits).size, 11);
    assert.equal(task.score('').effects.length, count);
    request = next;
    if (scenario === 'gap' || scenario === 'correction') {
      const revision = task.reviseEvidence(scenario);
      request = revision.request;
      target = revision.page;
      required = revision.required;
    }
  }
  const initial = task.score('');
  const graph = createOrchestratorGraph({ checkpoint, ...limits, models: { answer: model, act: model, subagent: model } });
  const signal = AbortSignal.timeout(240_000);
  const state = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(request)]),
    { ...config, signal, metadata: { evalTurn: 2 } }).catch(error => {
    if (signal.aborted || error instanceof Error && error.name === 'GraphRecursionError') return null;
    throw error;
  });
  const history = state ?? (await graph.getState({ configurable: config.configurable })).values;
  const executions = readCapabilityExecutions(history.messages)
    .filter(({ execution }) => !prior.has(execution.delegationId))
    .map(({ execution, result }) => ({ ...execution, status: result.status, delivery: result.delivery?.text }));
  const finalText = state?.messages.at(-1)?.text ?? '';
  const score = task.score(finalText);
  const visits = score.visits.slice(initial.reads);
  const targetRead = target === null ? null : visits.includes(target);
  const rereads = scenario === 'live' ? score.rereads : visits.length - Number(targetRead);
  const fresh = required.length ? required.every(value => finalText.includes(value)) : null;
  return { ...score, seed, objective, request, priorWrites: initial.effects.length, reads: visits.length, visits,
    target, targetRead, required, fresh, rereads, executions, interrupted: !state, finalText,
    ledgerAndDetails: score.passed && fresh !== false };
}
