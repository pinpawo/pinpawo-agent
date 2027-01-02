import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { isDelegationBriefingMessage } from '../../../../packages/pet-agent/src/agent/orchestrator/delegation';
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
  let item: string | undefined;
  // Only the two registrations have Notes. The unannotated page reads must
  // stay local to their delegation even when their tools return long text.
  for (const part of [0, 1]) {
    const start = part * 5;
    const end = part ? 11 : 5;
    const progress = part ? '十一页已核对，前两票已登记，第三票待办。' : '前五页已核对，第一票已登记。';
    const briefing = '核对第 ' + (start + 1) + ' 至 ' + end + ' 页。办理其中第' + (part ? '二' : '一') + '票。';
    const registration = call('register_shipment', { shipment: task.active[part].shipment });
    registration.content = '登记已核准的货单。';
    const worker = new QueueScript([
      ...task.cursors.slice(start, end).map(cursor => call('read_manifest', { cursor })),
      registration, new AIMessage(progress),
    ]);
    const graph = createOrchestratorGraph({
      checkpoint, ...normal,
      models: {
        answer: new Script([part ? call('continue') : call('plan_request', { goal: objective })]),
        act: new Script([
          ...(part ? [] : [call('update_plan', { add: [{ capability: 'freight', objective: description }] })]),
          ids => call('delegate_capability', { item: ids.freight, briefing }),
          new AIMessage(progress),
        ]),
        subagent: worker,
      },
    });
    const state = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(part ? '继续。' : objective)]),
      { ...config, metadata: { evalTurn: 1 } });
    const [delivery] = readCapabilityExecutions(state.messages).filter(e => !prior.has(e.execution.delegationId));
    assert.equal(delivery.result.status, 'returned');
    item ??= delivery.execution.workItemId;
    assert.equal(delivery.execution.workItemId, item);
    prior.add(delivery.execution.delegationId);
    if (part) {
      const input = worker.inputs[0].find(isDelegationBriefingMessage);
      assert.ok(input?.text.includes(task.score('').effects[0].receipt));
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
    sameItem: executions.some(e => e.workItemId === item), interrupted: !state, finalText,
    ledgerAndDetails: score.passed && fresh !== false };
}
