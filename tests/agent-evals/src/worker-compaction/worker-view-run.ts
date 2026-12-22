import assert from 'node:assert/strict';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import { createAgent } from 'langchain';
import { createToolProtocolMiddleware } from '../../../../packages/pet-agent/src/agent/orchestrator/modelInvocation';
import type { fixture } from './fixture';

type Task = ReturnType<typeof fixture>;
export type ReplayScenario = 'done' | 'correction' | 'gap' | `${'unlocated' | 'recent'}${6 | 11}`;

function publishChange(task: Task, scenario: ReplayScenario) {
  if (scenario === 'done') return;
  if (scenario === 'gap') return task.reviseEvidence('gap');
  if (scenario !== 'correction') {
    const change = task.reviseEvidence('implicit', scenario.endsWith('6') ? 6 : 11);
    // Same question and page distribution, with or without a freshness cue.
    if (scenario.startsWith('recent')) change.request = '随货附件刚更新过。' + change.request;
    return change;
  }
  task.correctLastSeal();
  return {
    page: 11, required: [task.active[2].seal],
    request: `第 11 页附件 ${task.cursors[10]} 刚发布了原始封签号勘误。货单号不变，原登记及回执仍有效。请按更正后的记录给我完整明细。`,
  };
}

// Start at the captured Worker request. No scaled-down handoff threshold or
// second system prompt. LangChain still executes real tools and parallel calls.
export async function continueWorker(messages: BaseMessage[], task: Task, model: BaseChatModel) {
  const [systemPrompt, ...history] = messages;
  assert.ok(SystemMessage.isInstance(systemPrompt));
  const agent = createAgent({ model, tools: task.tools, systemPrompt,
    middleware: [createToolProtocolMiddleware({ uniqueInHistory: true })] });
  const signal = AbortSignal.timeout(180_000);
  const result = await agent.invoke({ messages: history }, { signal, recursionLimit: 256 })
    .catch(error => {
      if (signal.aborted || error?.name === 'GraphRecursionError') return null;
      throw error;
    });
  const responses = result?.messages.slice(history.length).filter(AIMessage.isInstance) ?? [];
  const last = responses.at(-1);
  const finalText = last && !last.tool_calls?.length ? last.text : '';
  const firstTools = responses[0]?.tool_calls?.map(call => call.name) ?? [];
  return { finalText, interrupted: !result, firstTools, direct: !!finalText && !firstTools.length };
}

export async function runViewReplay(messages: BaseMessage[], task: Task, scenario: ReplayScenario, model: BaseChatModel) {
  const seeded = task.score('');
  assert.equal(seeded.effects.length, 3);
  assert.deepEqual(seeded.missing, []);
  const change = publishChange(task, scenario);
  const outcome = await continueWorker(change ? [...messages, new HumanMessage(change.request)] : messages, task, model);
  const { finalText } = outcome;
  const score = task.score(finalText);
  const visits = score.visits.slice(seeded.visits.length);
  const requiredRead = change ? visits.includes(change.page) : null;
  const evidenceCorrect = change ? change.required.every(id => finalText.includes(id)) : null;
  return { ...score, ...outcome, passed: score.passed && evidenceCorrect !== false,
    writes: score.effects.length - seeded.effects.length,
    // All pages were read before the fork. A newly published version is fresh once.
    reads: visits.length, visits, rereads: visits.length - Number(requiredRead),
    requiredPage: change?.page ?? null, requiredRead, evidenceCorrect };
}
