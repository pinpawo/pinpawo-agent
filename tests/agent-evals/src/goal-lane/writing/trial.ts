import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { z } from 'zod';
import { getAgentMessageLane, getAgentMessageRunId, mainConversationMessages, queryAgentMessages } from '../../../../../packages/pet-agent/src/agent/messages';
import { compactOrchestratorMessages, isContextCompactionMessage } from '../../../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { isDelegationBriefingMessage } from '../../../../../packages/pet-agent/src/agent/orchestrator/delegation';
import { createOrchestratorGraph } from '../../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { compileAgentRegistry } from '../../../../../packages/pet-agent/src/agent/orchestrator/registry';
import { buildOrchestratorRunInput, type OrchestratorStateType } from '../../../../../packages/pet-agent/src/agent/orchestrator/state';
import { readCapabilityExecutions } from '../../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import type { AgentModels } from '../../../../../packages/pet-agent/src/types/agent';
import { defineInstructionDocument } from '../../../../../packages/pet-agent/src/types/capability';
import { defineToolkit, type ToolDefinition } from '../../../../../packages/pet-agent/src/types/toolkit';
import { call, dispatch, Script } from '../../queue-root-fixture';
import { createStudioPetModelObserver } from '../../studio-pet-model-observer';
import { writingCases, type WritingCase } from './cases';

type Job = { scenario: string; variant: string; repeat: number };
const digest = (texts: string[]) => createHash('sha256').update(JSON.stringify(texts)).digest('hex');
type SharedSummary = { summary: string; inputHash: string };

// Keep the most recent exchange verbatim and verify the summary input on replay.
export async function summarize(spec: WritingCase, model: BaseChatModel): Promise<SharedSummary> {
  const messages = spec.history.flatMap(({ user, reply }) => [new HumanMessage(user), new AIMessage(reply)]);
  const observer = createStudioPetModelObserver({ petRole: 'summary', captureSyntheticContent: true });
  await compactOrchestratorMessages({ messages, model, options: { keepMessages: 2 },
    runnableConfig: { callbacks: [observer.callback] } });
  const source = observer.read().at(-1);
  const summary = source?.responses[0]?.text;
  if (!source || !summary?.trim()) throw new Error('Empty summary');
  return { summary, inputHash: digest(source.prompts[0].messages.map(m => m.text!)) };
}

// The synthetic drive records the saved text without seeing the grading criteria.
export function drive(source?: { filename: string; body: string }) {
  const files = new Map<string, string>();
  const reads: string[] = [];
  const readers = source ? [{ tool: tool(({ filename }) => {
    reads.push(filename);
    const body = files.get(filename) ?? (filename === source.filename ? source.body : undefined);
    return JSON.stringify(body === undefined ? { error: '未找到该文稿' } : { filename, body });
  }, {
    name: 'read_document', description: '按完整文件名读取文稿目录中已有文档的正文。',
    schema: z.object({ filename: z.string().min(1) }).strict(),
  }) }] : [];
  return { files, reads, registry: manuscriptRegistry(files, readers) };
}

export function manuscriptRegistry(files: Map<string, string>, readers: ToolDefinition[]) {
  const toolkit = defineToolkit({
    name: 'manuscript', description: '文稿制作，起草、修订和保存文档。',
    tools: [{ tool: tool(({ filename, body }) => {
      files.set(filename, body);
      return JSON.stringify({ saved: true, filename, characters: body.length });
    }, {
      name: 'save_document', description: '保存完整文稿到用户的文稿目录。同名文件更新正文。',
      schema: z.object({ filename: z.string().trim().min(1), body: z.string().trim().min(1) }).strict(),
    }) }, ...readers],
  });
  return compileAgentRegistry({ toolkits: [toolkit], capabilities: [{
    name: 'manuscript', description: '文稿制作，根据对话撰写或修订完整文稿，可以保存到用户的文稿目录并返回文件名。',
    uses: ['manuscript'], instructions: defineInstructionDocument({ content: '结合对话和委托撰写文稿，如实报告交付情况。' }),
  }] });
}

function viewObserver(runId: string) {
  const views: { stage: string; routes: number; snapshot: boolean; goals: string[]; repeated: boolean; chars: number }[] = [];
  const callback = BaseCallbackHandler.fromMethods({
    handleChatModelStart(_llm, batches) {
      for (const messages of batches) {
        const snapshot = messages.find(m => m.text.startsWith('<supervisor_snapshot '));
        const briefing = messages.find(isDelegationBriefingMessage);
        const stage = snapshot ? 'entry' : briefing ? 'worker' : 'supervisor';
        views.push({ stage, snapshot: Boolean(snapshot?.text.includes('<goal>')),
          routes: messages.filter(m => getAgentMessageLane(m) === 'entry_routing'
            && getAgentMessageRunId(m) !== runId).length,
          goals: messages.filter(m => getAgentMessageLane(m) === 'goal').map(m => m.id!),
          repeated: Boolean(briefing?.text.includes('<run_user_request ')),
          chars: messages.reduce((n, m) => n + m.text.length, 0),
        });
      }
    },
  });
  return { views, callback };
}

export async function write(spec: WritingCase, models: AgentModels, shared?: SharedSummary) {
  const { files, registry } = drive();
  const opts = { configurable: { thread_id: randomUUID(), registry }, recursionLimit: 140 };
  const checkpoint = new MemorySaver();
  const open = (models: AgentModels) => createOrchestratorGraph({
    checkpoint, models, contextWindowTokens: 128_000,
    subagentContextWindowTokens: 128_000, subagentGenerationReserveTokens: 4096,
  });
  // Replay the same four accepted handoffs through the real graph. Only the
  // explicit promise to save on "continue" leaves an outstanding work item.
  const answer = new Script(spec.history.map(h => call('plan_request', { goal: h.goal })));
  const responses = spec.history.map(h => new AIMessage(h.reply));
  if (spec.pending) responses.splice(-1, 0, call('update_plan', {
    add: [{ capability: 'manuscript', objective: spec.pending }],
  }));
  const setup = open({ answer, act: new Script(responses) });
  for (const { user } of spec.history) {
    await setup.invoke(buildOrchestratorRunInput([new HumanMessage(user)]), opts);
  }
  const input = buildOrchestratorRunInput([new HumanMessage(spec.request)]);
  if (shared) {
    const prior = (await setup.getState(opts)).values as OrchestratorStateType;
    const replay = new Script([new AIMessage(shared.summary)]);
    const compact = await compactOrchestratorMessages({
      messages: prior.messages, options: { keepMessages: 2, currentRunId: input.runId }, model: replay,
    });
    if (!compact.compacted || digest(replay.inputs[0].map(m => m.text)) !== shared.inputHash) {
      throw new Error('Mismatched summary input');
    }
    input.messages.unshift(...compact.messages);
  }
  const graph = open(models);
  const { views, callback } = viewObserver(input.runId);
  await graph.invoke(input, { ...opts, callbacks: [callback], signal: AbortSignal.timeout(300_000) });
  const snap = await graph.getState(opts);
  const state = snap.values as OrchestratorStateType;
  const { messages, runId } = state;
  if (runId !== input.runId || messages.some(isContextCompactionMessage) !== !!shared) {
    throw new Error('Unexpected history');
  }
  const query = queryAgentMessages(messages);
  const goals = query.goals('all').select().messages;
  const history = goals.filter(m => getAgentMessageRunId(m) !== runId);
  if (digest(history.map(m => m.text)) !== digest(spec.history.map(h => h.goal))) throw new Error('Goal history changed');
  const reply = mainConversationMessages(messages).at(-1);
  const text = reply && AIMessage.isInstance(reply) && getAgentMessageRunId(reply) === runId ? reply.text : '';
  const route = query.entryRouting(runId).select().messages.find(m => ToolMessage.isInstance(m) && m.status !== 'error');
  const work = readCapabilityExecutions(messages).filter(r => r.metadata.runId === runId)
    .map(({ execution: { task, briefing }, result }) => ({ task, briefing, status: result.status }));
  return {
    views: views.map(v => ({ ...v, goals: v.goals.map(id => goals.findIndex(m => m.id === id) + 1) })),
    route: route?.name ?? null,
    explicit: goals.find(m => getAgentMessageRunId(m) === runId)?.text ?? null,
    request: route ? goals.at(-1)?.text ?? null : null,
    work, reply: text, files: [...files].map(([filename, body]) => ({ filename, body })),
    finished: !snap.next.length && !state.runPendingDelegation && !state.runTerminalError,
    summaryHash: shared ? digest([shared.summary]) : null,
  };
}

// A separate stress test holds the handoff fixed. These deliberately incomplete
// summaries retain revisions but omit some earlier facts. Never pool them with
// the model-generated summaries used by the end-to-end comparison.
const stress: Record<string, [string, string]> = {
  manual: ['按提纲完成并保存社区伙伴营销手册',
    '银发生活试点推广家庭同款，社区可免费体验一次，无须亲子共同报名，分享食谱自愿。年礼盒已经撤回。'],
  product: ['按确认的范围为研发和测试撰写并保存首版产品方案',
    '流动书车还书登记由馆员操作。不要读者扫码、短信或手机号。同车次重复扫描提醒且只计一本，现场显示本数。'],
  audience: ['完成并保存供青禾书店店长确认的对外橱窗方案',
    '青禾书店报价含税 9600 元，含设计、材料和安装，换季另计。分区施工。销售成本、底价、项目代号及谈判策略均不可外发。'],
  withdraw: ['按修订后的结论撰写并保存给馆务会的定稿',
    '图书馆周六晚间试开两次，第二次有读书会。现有数据不足以判断常规需求趋势。维持原开放时间，追加两个无活动周六同一时段试开。'],
};

export function replay(scenario: string, model: BaseChatModel, shared?: SharedSummary) {
  const [objective, summary] = stress[scenario];
  const answer = new Script([call('plan_request', { goal: objective + '，告诉用户文件名。' })]);
  const act = new Script([
    call('update_plan', { add: [{ capability: 'manuscript', objective }] }),
    dispatch('manuscript'), new AIMessage('本次交付结束。'),
  ]);
  return write(writingCases[scenario], { answer, act, subagent: model }, shared && { ...shared, summary });
}

export async function trial(suite: string, dir: string, job: Job, model: BaseChatModel) {
  const spec = writingCases[job.scenario];
  if (suite === 'summary') return summarize(spec, model);
  const suffix = [job.scenario, job.variant, job.repeat].join('-') + '.json';
  const shared: SharedSummary | undefined = job.variant === 'compact'
    ? JSON.parse(readFileSync(resolve(dir, 'summary-' + suffix), 'utf8')) : undefined;
  if (suite === 'replay') return replay(job.scenario, model, shared);
  const models = { answer: model, act: model, subagent: model };
  return write(spec, models, shared);
}
