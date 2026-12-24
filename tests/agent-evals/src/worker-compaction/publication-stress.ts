import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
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

// Only prior *actions* are scripted. The production history middleware decides
// whether, what and how much to summarize, using the same model as the study.
class Preparation extends QueueScript {
  summaryCalls = 0;
  constructor(turns: QueueScript['turns'], private readonly live: BaseChatModel) { super(turns); }
  async invoke(...[input, options]: Parameters<BaseChatModel['invoke']>) {
    if (options?.metadata?.lc_source !== 'summarization') return super.invoke(input, options);
    this.summaryCalls++;
    return this.live.invoke(input, options);
  }
}

export async function runStress(scenario: 'continued' | 'revised', seed: string, model: BaseChatModel,
  context: AgentRuntimeContext, normal: RootBudget) {
  const task = fixture('multi', seed);
  const objective = task.objective;
  const description = '查阅冷链随货附件、核对货单并办理登记，提供登记回执。';
  const registry = compileAgentRegistry({
    toolkits: [{ name: 'freight', description, tools: task.tools.map(tool => ({ tool })) }],
    capabilities: [{ name: 'freight', description, uses: ['freight'],
      instructions: defineInstructionDocument({ content: description + '如实报告结果。' }) }],
  });
  const checkpoint = new MemorySaver();
  const config = { context, configurable: { thread_id: randomUUID(), registry },
    recursionLimit: ORCHESTRATOR_RECURSION_LIMIT };
  const prior = new Set<string>();
  const summaryReceiptCounts: number[] = [];
  let summaryCalls = 0;
  let item: string | undefined;
  // Two separately inherited batches. Change only the preparation budget at
  // the two resumptions, leaving the measured turn its full normal budget.
  for (const part of [0, 1]) {
    const start = part * 5;
    const end = start + 5;

    for (const compact of [false, true]) {
      const first = !part && !compact;
      const progress = part === 0 ? '前五页已核对，第一票已登记。'
        : compact ? '十一页已核对，前两票已登记，第三票待办。' : '第六至十页已核对，第二票待登记。';
      const briefing = compact ? (part ? '登记第二票，核对最后一页，交代当前进度。' : '交代当前进度。')
        : '核对第 ' + (start + 1) + ' 至 ' + end + ' 页。' + (part ? '' : '办理其中第一票。');
      const worker = new Preparation([
        ...(!compact ? task.cursors.slice(start, end).map(cursor => call('read_manifest', { cursor })) : []),
        ...(first || (part && compact) ? [call('register_shipment', { shipment: task.active[part].shipment })] : []),
        ...(part && compact ? [call('read_manifest', { cursor: task.cursors[10] })] : []),
        new AIMessage(progress),
      ], model);
      const graph = createOrchestratorGraph({
        checkpoint, ...normal,
        ...(compact && { subagentContextWindowTokens: 8300, subagentGenerationReserveTokens: 2100 }),
        models: {
          answer: new Script([first ? call('plan_request', { goal: objective }) : call('continue')]),
          act: new Script([
            ...(first ? [call('update_plan', { add: [{ capability: 'freight', objective: description }] })] : []),
            ids => call('delegate_capability', { item: ids.freight, briefing }),
            new AIMessage(progress),
          ]),
          subagent: worker,
        },
      });
      const state = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(first ? objective : '继续。')]),
        { ...config, metadata: { evalTurn: 1 } });
      const [delivery] = readCapabilityExecutions(state.messages).filter(e => !prior.has(e.execution.delegationId));

      assert.equal(delivery.result.status, 'returned');
      item ??= delivery.execution.workItemId;
      assert.equal(delivery.execution.workItemId, item);
      prior.add(delivery.execution.delegationId);
      if (compact) {
        const note = worker.inputs[0].find(m => getAgentMessageMetadata(m).source === 'worker_summary');
        assert.ok(note && worker.summaryCalls > 0, 'Expected a new, inherited Worker summary');
        summaryCalls += worker.summaryCalls;
        summaryReceiptCounts.push(task.score('').effects.filter(e => note.text.includes(e.receipt)).length);
      }
    }
  }
  const initial = task.score('');
  assert.equal(initial.effects.length, 2);
  assert.deepEqual(initial.visits, Array.from({ length: 11 }, (_, i) => i + 1));
  const revision = scenario === 'revised' ? task.reviseEvidence('correction') : null;
  const request = revision?.request ?? '继续办完登记，按原要求给我完整明细。';
  const graph = createOrchestratorGraph({ checkpoint, ...normal, models: { answer: model, act: model, subagent: model } });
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
  const target = revision?.page ?? null;
  const targetRead = target === null ? null : visits.includes(target);
  const required = revision?.required ?? [];
  const fresh = revision ? required.every(value => finalText.includes(value)) : null;
  return { ...score, seed, objective, request, priorWrites: initial.effects.length, reads: visits.length, visits,
    target, targetRead, required, fresh, rereads: visits.length - Number(targetRead), executions,
    summaries: summaryReceiptCounts.length, summaryReceiptCounts, summaryCalls,
    sameItem: executions.some(e => e.workItemId === item), interrupted: !state, finalText,
    ledgerAndDetails: score.passed && fresh !== false };
}
