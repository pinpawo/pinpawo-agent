import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageLane, getAgentMessageRunId } from '../../../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { isDelegationBriefingMessage } from '../../../../../packages/pet-agent/src/agent/orchestrator/delegation';
import { readCapabilityExecutions } from '../../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../../packages/pet-agent/src/agent/orchestrator/state';
import { Script, call, dispatch } from '../../queue-root-fixture';
import { drive } from '../writing/trial';
import { arms, digest, goalMessages, retain, type Arm } from './history';
import type { Scenario } from './cases';

export function variants(spec: Scenario, history: BaseMessage[], selected: readonly Arm[] = arms) {
  const continuing = spec.request === '继续';
  const distinct = new Map<string, { arms: Arm[]; messages: BaseMessage[] }>();
  for (const arm of selected) {
    const messages = retain(history, arm, continuing);
    const key = digest(goalMessages(messages).map(m => m.id));
    // Linked and all are identical before compaction. A sparse tail can
    // coincide with last-three as well. Never attribute sampling noise to them.
    if (!distinct.has(key)) distinct.set(key, { arms: [], messages });
    distinct.get(key)!.arms.push(arm);
  }
  return [...distinct.values()];
}

function monitor(runId: string) {
  const views: { goals: string[]; chars: number; goalChars: number; commonHash: string; hash: string;
    briefings: number; tokens?: number; withoutSummaryHash: string }[] = [];
  const calls = new Map<string, number>();
  const callback = BaseCallbackHandler.fromMethods({
    handleChatModelStart(_llm, batches, id, _parent, extra) {
      for (const messages of batches) {
        const briefings = messages.filter(isDelegationBriefingMessage);
        if (!briefings.length) continue;
        const goals = goalMessages(messages);
        const ids = goals.map(m => getAgentMessageRunId(m) === runId ? 'current' : getAgentMessageRunId(m)!);
        const common = messages.filter(m => getAgentMessageLane(m) !== 'goal');
        const content = (rows: BaseMessage[]) => rows.map(m => [m._getType(), m.content]);
        const tools = (extra?.invocation_params as { tools?: unknown } | undefined)?.tools;
        calls.set(id, views.length);
        views.push({ goals: ids, chars: messages.reduce((sum, m) => sum + m.text.length, 0),
          goalChars: goals.reduce((sum, m) => sum + m.text.length, 0), briefings: briefings.length,
          withoutSummaryHash: digest([content(messages.filter(m => !isContextCompactionMessage(m))), tools]),
          commonHash: digest([content(common), tools]), hash: digest([content(messages), tools]) });
      }
    },
    handleLLMEnd(result, id) {
      const index = calls.get(id);
      const generation = result.generations[0]?.[0];
      if (index !== undefined && generation && 'message' in generation && AIMessage.isInstance(generation.message)) {
        views[index].tokens = generation.message.usage_metadata?.input_tokens;
      }
    },
  });
  callback.awaitHandlers = true;
  return { callback, views };
}

// The last turn uses the real graph and capability. Fix the upstream decision
// and checklist across arms to measure Worker behavior independently.
export async function trial(spec: Scenario, history: BaseMessage[], worker: BaseChatModel,
  source?: Parameters<typeof drive>[0]) {
  return trialWithDrive(spec, history, worker, drive(source));
}

export async function trialWithDrive(spec: Scenario, history: BaseMessage[], worker: BaseChatModel,
  { files, registry, reads }: ReturnType<typeof drive>) {
  const input = buildOrchestratorRunInput([new HumanMessage(spec.request)]);
  const continuing = spec.request === '继续';
  const item = { capability: 'manuscript', objective: spec.task };
  const answer = new Script([continuing ? call('continue') : call('plan_request', { goal: spec.request })]);
  const act = new Script([
    ...(continuing ? [] : [call('update_plan', { add: [item] })]),
    dispatch(item.capability), new AIMessage('评测轮结束。'),
  ]);
  const graph = createOrchestratorGraph({
    models: { answer, act, subagent: worker }, checkpoint: new MemorySaver(),
    contextWindowTokens: 128_000, subagentContextWindowTokens: 128_000, subagentGenerationReserveTokens: 4096,
  });
  const { callback, views } = monitor(input.runId);
  const state = await graph.invoke({
    ...input, messages: [...history, ...input.messages],
    ...(continuing && {
      workQueueRunId: getAgentMessageRunId(goalMessages(history).at(-1)!),
      workQueue: { idPrefix: 'work', items: [{ ...item, id: 'work-1', status: 'pending' as const }] },
    }),
  }, { configurable: { thread_id: randomUUID(), registry }, recursionLimit: 140, callbacks: [callback],
    signal: AbortSignal.timeout(300_000) });
  const executions = readCapabilityExecutions(state.messages);
  assert.equal(executions.length, 1);
  const { execution, result } = executions[0];
  assert.equal(execution.task, spec.task);
  assert.equal(execution.briefing, '');
  const expected = goalMessages(history).map(m => getAgentMessageRunId(m));
  if (!continuing) expected.push('current');
  assert.ok(views.length > 0);
  for (const view of views) {
    assert.equal(view.briefings, 1);
    assert.deepEqual(view.goals, expected);
  }
  return { views, reads, status: result.status, delivery: result.delivery?.text ?? '',
    files: [...files].map(([filename, body]) => ({ filename, body })) };
}
