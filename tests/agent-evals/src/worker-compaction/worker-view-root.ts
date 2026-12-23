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
import { defineInstructionDocument } from '../../../../packages/pet-agent/src/types/capability';
import { Script, call, complete } from '../queue-root-fixture';
import { QueueScript } from '../queue-scripted-model';
import { recheckFixture } from './recheck-fixture';
import { runStage, settings, type RootBudget } from './stage';

export async function runViewRoot(scenario: 'live' | 'roomy' | 'correction' | 'gap' | 'resume' | 'settled', seed: string,
  model: BaseChatModel, entry?: BaseChatModel, budget?: RootBudget, continuationBudget = budget) {
  if (scenario === 'live' || scenario === 'roomy') {
    // Same cold start, tools and data. Only the available context changes.
    const limits = { ...settings, entry, budget, window: scenario === 'live' ? settings.window : 64_000 };
    const { thresholds, cuts, compacted, stops, ...result } = await runStage('native', 'multi', seed, model, model, limits);
    return { ...result, targetPage: null, targetRead: null, requiredVisible: null };
  }

  const { task, objective, item, table, lastRecord, score: grade } = recheckFixture('plain', seed);
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'freight', description: '冷链随货记录和登记', tools: task.tools.map(tool => ({ tool })) }],
    capabilities: [{ name: 'general', description: '核对冷链随货记录，办理登记并反馈明细。', uses: ['freight'],
      instructions: defineInstructionDocument({ content: '依据实际随货记录办理用户要求的业务，并如实报告结果。' }) }],
  });
  const checkpoint = new MemorySaver();
  const config = { configurable: { thread_id: randomUUID(), registry }, recursionLimit: ORCHESTRATOR_RECURSION_LIMIT };

  // Fixed first turn in a real child graph. All tools run, so the old data,
  // receipt IDs and delivery are pinned before publishing any changed evidence.
  const settled = scenario === 'settled';
  const priorWrites = settled ? 3 : 2;
  const worker = new QueueScript([
    ...task.cursors.map(cursor => call('read_manifest', { cursor })),
    ...task.active.slice(0, priorWrites).map(({ shipment }) => call('register_shipment', { shipment })),
    () => new AIMessage(settled ? '已核对全部 11 页，三票均已登记。\n' + table(3)
      : ['已核对全部 11 页，仅第 1、6、11 页有已核准货单。前两票已登记。',
      table(2), lastRecord + ' 这一票尚未登记。'].join('\n')),
  ]);
  const setup = createOrchestratorGraph({
    checkpoint, subagentContextWindowTokens: 64_000, subagentGenerationReserveTokens: settings.reserve,
    ...budget,
    models: {
      answer: new Script([call('delegate_once', { objective })]),
      act: new Script([
        call('update_plan', { add: [{ capability: 'general', objective: item }] }),
        ids => call('delegate_capability', { item: ids.general, briefing: objective }),
        ...(settled ? [complete('general'), () => new AIMessage('三票均已登记。\n' + table(3))]
          : [new AIMessage('已核对 11 页随货记录，3 票中已登记 2 票，第 11 页的货单还有待登记。')]),
      ]),
      subagent: worker,
    },
  });
  const prior = await setup.invoke(buildOrchestratorRunInput([new HumanMessage(objective)]),
    { ...config, metadata: { evalTurn: 1 } });
  const [first] = readCapabilityExecutions(prior.messages);
  const initial = task.score('');
  assert.equal(first.result.status, 'returned');
  assert.equal(initial.effects.length, priorWrites);
  assert.equal(new Set(initial.visits).size, 11);
  const revision = scenario === 'resume' || settled
    ? { page: null, required: [] as string[], request: settled
      ? '请整理刚才办好的登记明细，每票一行，列出完整货单号、原始封签号和登记回执号。' : '继续' }
    : task.reviseEvidence(scenario);

  // Historical comparisons pinned the Entry route. The production regression
  // passes a real Entry model and leaves all routing decisions to the graph.
  const graph = createOrchestratorGraph({
    checkpoint, subagentContextWindowTokens: settings.window, subagentGenerationReserveTokens: settings.reserve,
    ...continuationBudget,
    models: { answer: entry ?? new Script([call('continue')]), act: model, subagent: model },
  });
  const signal = AbortSignal.timeout(settings.timeout);
  const state = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(revision.request)]),
    { ...config, signal, metadata: { evalTurn: 2 } }).catch(error => {
    if (signal.aborted || error instanceof Error && error.name === 'GraphRecursionError') return null;
    throw error;
  });

  const history = state ?? (await graph.getState({ configurable: config.configurable })).values;
  const executions = readCapabilityExecutions(history.messages)
    .filter(({ execution }) => execution.delegationId !== first.execution.delegationId)
    .map(({ execution, result }) => ({ id: execution.delegationId, item: execution.workItemId,
      task: execution.task, briefing: execution.briefing, status: result.status, delivery: result.delivery?.text }));
  const finalText = state?.messages.at(-1)?.text ?? '';
  const score = grade(finalText);
  const requiredVisible = revision.required.every(token => finalText.includes(token));
  // Count the first visit to the new version as fresh. Visits and the choice
  // of work item explain the outcome but never determine success.
  const visits = score.visits.slice(initial.reads);
  const targetRead = revision.page === null ? null : visits.includes(revision.page);
  return { ...score, seed, objective, finalText, executions, interrupted: !state, passed: score.passed && requiredVisible,
    targetPage: revision.page, targetRead, requiredVisible: revision.page === null ? null : requiredVisible, visits, reads: visits.length,
    owners: Object.fromEntries(task.toolOwners), priorWrites: initial.effects.length,
    rereads: visits.length - Number(targetRead), revision,
    sameItem: executions.filter(e => e.item === first.execution.workItemId).length };
}
