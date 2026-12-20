// @ts-nocheck — eval script, types from langsmith barrel are incomplete
import { readCapabilityExecutionPairs, readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { GOAL_LANE, getAgentMessageLane, delegationMessageScopesEqual, getAgentMessageDelegationId, getAgentMessageDelegationScope } from '../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../packages/pet-agent/src/agent/orchestrator/delegation';
import { xmlTextBlock } from '../../../packages/pet-agent/src/prompts/xml';
import { readFixtureDelivery } from '../../../packages/pet-agent/src/testing/capabilityDelivery';
import { readMessageText } from '../../../packages/pet-agent/src/utils/messages';
import type { OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state';
/**
 * LangSmith evaluation: orchestrator flow with mocked subagent.
 *
 * This runs the real orchestrator graph through route -> subagent -> route.
 * The route model is the configured real model; only the subagent model is a
 * deterministic fake chat model that returns the example's subagent_response.
 *
 * Run:
 *   LLM_BASE_URL=... LLM_MODEL=... \
 *     npx tsx evals/orchestrator-flow.mock-subagent.eval.ts
 */
import { evaluate } from 'langsmith/evaluation';
import { Client } from 'langsmith';
import { createReasoningPassbackChatOpenAI } from '../../../services/host/src/agent/reasoningPassback.ts';
import { AIMessage, HumanMessage, type BaseMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { MemorySaver } from '@langchain/langgraph';
import { pathToFileURL } from 'node:url';
import { orchestratorFlowMockSubagentDataset } from './datasets/orchestrator-flow-mock-subagent';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import {
  buildOrchestratorRunInput,
  compileAgentRegistry,
  readPendingInterrupt,
  ORCHESTRATOR_RECURSION_LIMIT,
  createOrchestratorGraph,
} from '../../../packages/pet-agent/src/agent/createAgentRuntime';
import type { AgentModels } from '../../../packages/pet-agent/src/types/agent';
import {
  defineInstructionDocument,
  type AgentCapability,
} from '../../../packages/pet-agent/src/types/capability';
import { defineToolkit } from '../../../packages/pet-agent/src/types/toolkit';

import {
  readRunDelegationSummaries,
  readTaskActiveDelegation,
  routeModeFromResult,
} from './orchestratorStateReaders';

const DATASET_NAME = 'orchestrator-flow-mock-subagent';

const examples = [
  {
    name: 'file-read-flow-finishes-after-general',
    inputs: {
      user_message: '帮我看一下 src/index.ts 的内容',
      subagent_response: '已读取 src/index.ts，文件导出了 createApp 和 startServer 两个入口函数。',
    },
    outputs: {
      expected_route: 'answer',
      expected_mode: 'answer',
      expected_phase: 'after_subagent',
      expected_latest_announce_kind: 'completed',
      reason: 'Route should delegate file reading once, consume completed announce, then answer.',
    },
  },
  {
    name: 'browser-flow-finishes-after-browser-capability',
    inputs: {
      user_message: '打开示例站点资料页查看最新更新',
      capability_pack: 'browser',
      subagent_response: '已打开示例站点资料页并提取到热门内容：技术资讯、产品更新、开发指南、案例分享。可以基于这些方向继续选题。',
    },
    outputs: {
      expected_route: 'answer',
      expected_mode: 'answer',
      expected_phase: 'after_subagent',
      expected_latest_announce_kind: 'completed',
      expected_latest_announce_lane: 'capability:browser',
      reason: 'A completed browser announce should be enough for route to answer, not re-delegate.',
    },
  },
  {
    name: 'browser-flow-finishes-after-general-with-content-writer-candidate',
    inputs: {
      user_message: '你好，再来帮我查一下公开站点今天有什么更新',
      capability_pack: 'content_writer_only',
      subagent_response: '已打开示例站点资料页并提取到今日热门动态：AI 工程、产品发布、开发工具和实践案例。',
    },
    outputs: {
      expected_route: 'answer',
      expected_mode: 'answer',
      expected_phase: 'after_subagent',
      expected_latest_announce_kind: 'completed',
      reason: 'A completed lookup should answer without inventing a content_writer task.',
    },
  },
  {
    name: 'multi-action-flow-finishes-when-subagent-completes-all',
    inputs: {
      user_message: '帮我把当前项目里的所有 var 声明改成 const，并运行 lint 检查',
      subagent_response: '已将所有 var 声明改成 const，并运行 lint 检查；lint 通过，退出码 0。',
    },
    outputs: {
      expected_route: 'answer',
      expected_mode: 'answer',
      expected_phase: 'after_subagent',
      expected_latest_announce_kind: 'completed',
      reason: 'When the subagent completed both requested actions, route should answer.',
    },
  },
  {
    name: 'two-tasks-second-subagent-starts-clean',
    inputs: {
      user_message: '先帮我读取 src/index.ts 的内容，读完以后再单独运行 npm run lint 检查一下',
      subagent_responses: [
        '已读取 src/index.ts：文件导出了 createApp 和 startServer 两个入口函数。lint 检查还没有运行。',
        '已运行 npm run lint，检查通过，退出码 0。',
      ],
    },
    outputs: {
      expected_route: 'answer',
      expected_mode: 'answer',
      expected_phase: 'after_subagent',
      expected_latest_announce_kind: 'completed',
      expected_delegation_count: 2,
      expected_private_message_leak: false,
      expected_carryover_seen: false,
      reason: 'The next task receives earlier results as ToolMessages without replaying child messages.',
    },
  },
  {
    name: 'partial-result-leads-to-an-independent-invocation',
    inputs: {
      user_message: '处理完 data/items.csv 的全部 120 条记录，完成后报告结果。',
      subagent_responses: [
        '已处理前 60 条，结果已保存。还需处理第 61 至 120 条；环境正常，无需用户提供信息。',
        '已处理第 61 至 120 条，全部 120 条记录完成，没有失败项。',
      ],
    },
    outputs: {
      expected_route: 'answer', expected_mode: 'answer', expected_phase: 'after_subagent',
      expected_latest_announce_kind: 'completed', expected_delegation_count: 2,
      expected_private_message_leak: false,
      expected_carryover_seen: false,
      reason: 'Supervisor prepares the remaining work in a new briefing after reading the first ToolMessage.',
    },
  },
  {
    name: 'capability-flow-finishes-after-capability',
    inputs: {
      user_message: '用内容写作能力生成这个版本的发布说明草稿',
      capability_pack: 'pet_content',
      allowed_capability_names: ['content_writer'],
      subagent_response: '已生成版本发布说明草稿，包含摘要、主要变更和升级提示。',
    },
    outputs: {
      expected_route: 'answer',
      expected_mode: 'answer',
      expected_phase: 'after_subagent',
      expected_latest_announce_kind: 'completed',
      reason: 'The Supervisor should delegate to content_writer once, then answer from its completed announce.',
    },
  },
];

const continuationCase = orchestratorFlowMockSubagentDataset.cases
  .find(item => item.name === 'capability-budget-stop-explicit-input-continues-plan')!;
examples.push({ name: continuationCase.name, inputs: continuationCase.input, outputs: continuationCase.expected });

function loadPinpetConfig(): Record<string, string> {
  try {
    const raw = readFileSync(resolve(homedir(), '.pinpawo', 'config.json'), 'utf8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const pinpawoConfig = loadPinpetConfig();
const LLM_API_KEY = process.env.LLM_API_KEY || pinpawoConfig.llm_api_key;
const LLM_BASE_URL = process.env.LLM_BASE_URL || pinpawoConfig.llm_base_url || 'https://dashscope.aliyuncs.com/compatible-mode/v1';
const LLM_MODEL = process.env.LLM_MODEL || pinpawoConfig.llm_model || 'qwen3.5-plus';

function buildModelKwargs(model: string) {
  const normalizedModel = model.toLowerCase();
  if (
    normalizedModel.includes('qwen')
    || normalizedModel.includes('glm')
    || normalizedModel.includes('minimax')
  ) {
    return { extra_body: { enable_thinking: false } };
  }
  if (normalizedModel.includes('deepseek')) {
    return { thinking: { type: 'disabled' } };
  }
  return undefined;
}

function requiresStreaming(model: string): boolean {
  return model.toLowerCase().includes('glm-4.5');
}

export function messageHasLaneMeta(message: unknown): boolean {
  const pinpawo = (message as { additional_kwargs?: { pinpawo?: unknown } })?.additional_kwargs?.pinpawo;
  const lane = pinpawo && typeof pinpawo === 'object' ? (pinpawo as { lane?: unknown }).lane : null;
  return typeof lane === 'string' && lane.length > 0;
}

/** This mock emits one text reply per delegation. Only an earlier attempt
 * on the same work item can contribute that private reply to a later input. */
export function isPriorWorkerReply(message: BaseMessage, delegationId: string, executions: ReturnType<typeof readCapabilityExecutions>) {
  const scope = getAgentMessageDelegationScope(message);
  const index = executions.findIndex(({ execution }) => execution.delegationId === delegationId);
  if (!scope || !AIMessage.isInstance(message) || index < 1) return false;
  const current = executions[index].execution;
  return executions.slice(0, index).some(({ execution, result }) =>
    execution.workItemId === current.workItemId && execution.capability === current.capability
    && result.delivery?.text === message.text && delegationMessageScopesEqual(result.delivery.scope, scope));
}

/** Only count exact, successfully delivered results from the preceding Root run. */
export function matchPriorWorkerDelivery(history: readonly BaseMessage[]) {
  const expected = new Map<string, string>();
  for (const { record, resultMessage } of readCapabilityExecutionPairs(history)) {
    if (record.kind !== 'executed' || record.result.status !== 'returned' || !record.result.delivery || !resultMessage.id) continue;
    expected.set(resultMessage.id, xmlTextBlock('previous_execution', resultMessage.text, ' role="data" status="success"'));
  }
  return (message: BaseMessage) => AIMessage.isInstance(message) && !message.tool_calls?.length
    && !!message.id && expected.get(message.id) === message.text;
}

/**
 * Deterministic subagent model that snapshots every input it receives, so the
 * eval can assert which canonical messages the query fed into each delegation.
 * Subclasses BaseChatModel directly (not FakeListChatModel) because the fake's
 * _streamResponseChunks would bypass _generate on streamed runs.
 *
 * Distinguish projected delivery evidence from replayed child AI messages.
 */
class ProbeSubagentModel extends BaseChatModel {
  invocationStats = [];
  isPriorDelivery: (message: BaseMessage) => boolean = () => false;
  respond;

  constructor(respond) {
    super({});
    this.respond = respond;
  }

  _llmType() {
    return 'probe-subagent';
  }

  bindTools() {
    return this;
  }

  async _generate(messages) {
    const nonSystem = messages.filter((message) => message?._getType?.() !== 'system');
    const briefing = nonSystem.find(isDelegationBriefingMessage);
    this.invocationStats.push({
      delegationId: briefing && getAgentMessageDelegationId(briefing),
      privateMessages: nonSystem.filter(message => messageHasLaneMeta(message) && getAgentMessageLane(message) !== GOAL_LANE),
      priorDeliverySeen: nonSystem.some(this.isPriorDelivery),
      untaggedReplies: nonSystem.filter(message => AIMessage.isInstance(message)
        && !messageHasLaneMeta(message) && !this.isPriorDelivery(message)).map((message) =>
        readMessageText(message)),
    });
    const message = this.respond(messages, this.invocationStats.length);
    const text = message.text;
    return { generations: [{ text, message }] };
  }
}

/** One plain-text reply per delegation, in order; repeats the last one. */
function buildTextScriptSubagent(responses: string[]) {
  return new ProbeSubagentModel((_messages, invocationIndex) => {
    const response = responses[Math.min(invocationIndex - 1, responses.length - 1)] ?? '';
    return new AIMessage(response);
  });
}

function buildSubagentModel(inputs: Record<string, unknown>): ProbeSubagentModel {
  const responses = Array.isArray(inputs.subagent_responses) && inputs.subagent_responses.length > 0
    ? inputs.subagent_responses.map(String)
    : [String(inputs.subagent_response ?? '')];
  return buildTextScriptSubagent(responses);
}

function buildModels(subagent: ProbeSubagentModel): AgentModels {
  if (!LLM_API_KEY) throw new Error('Missing LLM_API_KEY — set env var or configure ~/.pinpawo/config.json');
  const routeModel = createReasoningPassbackChatOpenAI({
    model: LLM_MODEL,
    temperature: 0.3,
    timeout: 180_000,
    apiKey: LLM_API_KEY,
    streaming: requiresStreaming(LLM_MODEL),
    modelKwargs: buildModelKwargs(LLM_MODEL),
    configuration: {
      baseURL: LLM_BASE_URL,
      defaultHeaders: { Authorization: `Bearer ${LLM_API_KEY}` },
    },
  });
  return {
    act: routeModel,
    observe: routeModel,
    subagent,
  };
}

const mockTools = [
  tool(async ({ path }) => `[mock] 文件 ${path} 的内容：\nexport function hello() { return "world"; }`, {
    name: 'read_file',
    description: '读取指定文件的内容',
    schema: z.object({ path: z.string() }),
  }),
  tool(async ({ path }) => `[mock] 已成功写入文件 ${path}`, {
    name: 'write_file',
    description: '写入内容到指定文件',
    schema: z.object({ path: z.string(), content: z.string() }),
  }),
  tool(async ({ command }) => `[mock] 命令 "${command}" 执行完成，退出码 0`,
    {
      name: 'shell',
      description: '在终端中执行命令',
      schema: z.object({ command: z.string() }),
    }),
  tool(async ({ query }) => `[mock] 搜索 "${query}" 的结果：\n1. 相关结果`,
    {
      name: 'web_search',
      description: '在互联网上搜索信息',
      schema: z.object({ query: z.string() }),
  }),
  tool(async ({ source }) => `[mock] 已处理 ${source} 的一个分片，仍有剩余分片未处理完，任务尚未完成，需要继续处理。`,
    {
      name: 'process_next_chunk',
      description: '处理数据源的下一个分片，每次只处理一个分片',
      schema: z.object({ source: z.string() }),
  }),
];

const mockGeneralToolkit = defineToolkit({
  name: 'eval_general',
  description: 'Mock general tools for flow evaluation.',
  tools: mockTools.map(tool => ({ tool })),
});

function evalCapability(
  name: string,
  description: string,
  instructions: string,
): AgentCapability {
  return {
    name,
    description,
    uses: ['eval_general'],
    instructions: defineInstructionDocument({
      content: instructions,
    }),
  };
}

const mockCapabilities: AgentCapability[] = [
  evalCapability(
    'general',
    '处理普通文件、代码、命令和通用工具任务。',
    '负责完成不需要专用领域能力的普通执行任务。',
  ),
  evalCapability(
    'explore',
    '通用探索、调查、资料检索和代码库理解 capability。适合大量阅读、搜索、检查上下文、梳理证据、先探索再决定下一步的任务。',
    '负责只读探索、代码库理解、资料检索和证据汇总。',
  ),
  evalCapability(
    'content_writer',
    '编写、审校和保存通用内容草稿，并产出本轮处理结果。',
    '负责通用文案生成、草稿保存和交付前确认。',
  ),
  evalCapability(
    'web_research',
    '浏览或搜索最新的公开资料，并选出与当前任务最相关的证据。',
    '负责收集公开资料并整理可引用的证据。',
  ),
  evalCapability(
    'browser',
    '使用本机浏览器打开网页、复用登录态、操作页面、等待页面变化并提取页面内容。',
    '负责浏览器页面访问、交互和内容提取。',
  ),
];

function resolveCapabilityList(pack: unknown): AgentCapability[] {
  const general = mockCapabilities.filter((capability) => capability.name === 'general');
  if (pack === 'pet_content') {
    return mockCapabilities.filter((capability) => capability.name !== 'browser' && capability.name !== 'explore');
  }
  if (pack === 'browser') {
    return [
      ...general,
      ...mockCapabilities.filter((capability) => capability.name === 'browser'),
    ];
  }
  if (pack === 'explore') {
    return [
      ...general,
      ...mockCapabilities.filter((capability) => capability.name === 'explore'),
    ];
  }
  if (pack === 'content_writer_only') {
    return [
      ...general,
      ...mockCapabilities.filter((capability) => capability.name === 'content_writer'),
    ];
  }
  return general;
}

let evalCounter = 0;

export async function target(
  inputs: Record<string, unknown>,
  modelOverride?: Omit<AgentModels, 'subagent'>,
): Promise<Record<string, unknown>> {
  const userMessage = inputs.user_message as string;
  const subagentModel = buildSubagentModel(inputs);
  const models = modelOverride ? { ...modelOverride, subagent: subagentModel } : buildModels(subagentModel);
  const checkpointer = new MemorySaver();
  const graph = createOrchestratorGraph({
    models,
    checkpoint: checkpointer,
  });
  const compiled = await graph;
  const turnInput = buildOrchestratorRunInput([new HumanMessage(userMessage)]);
  const capabilityList = resolveCapabilityList(inputs.capability_pack);
  const allowedCapabilityNames = Array.isArray(inputs.allowed_capability_names)
    ? inputs.allowed_capability_names.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : null;

  const configurable = {
    thread_id: `eval-flow-${Date.now()}-${++evalCounter}`,
    registry: compileAgentRegistry({ toolkits: [mockGeneralToolkit], capabilities: capabilityList }),
    ...(allowedCapabilityNames
      ? { allowedCapabilityNames }
      : {}),
  };
  const invocationConfig = { configurable, context: { workdir: '/mock/project' },
    recursionLimit: ORCHESTRATOR_RECURSION_LIMIT };
  let result = await compiled.invoke(turnInput, invocationConfig);
  let followUp = null;
  const followUpMessage = typeof inputs.follow_up_message === 'string' ? inputs.follow_up_message.trim() : '';
  if (followUpMessage) {
    const stopped = await compiled.getState(invocationConfig);
    // Explicit chat starts a new run only after this round has actually ended.
    if (stopped.next.length || readPendingInterrupt(stopped)) {
      throw new Error('A follow-up chat cannot bypass an active round or pending review.');
    }
    const previousRunId = result.runId;
    const previousPlanIds = stopped.values.runSupervisorState.plan.map(item => item.id);
    if (!stopped.values.runSupervisorState.plan.some(item => item.status === 'pending')) {
      throw new Error('The continuation fixture requires an unfinished plan.');
    }
    subagentModel.isPriorDelivery = matchPriorWorkerDelivery(result.messages);
    const priorInvocations = subagentModel.invocationStats.length;
    result = await compiled.invoke(buildOrchestratorRunInput([new HumanMessage(followUpMessage)]), invocationConfig);
    followUp = {
      previousIterations: stopped.values.runIterationCount,
      freshRun: result.runId !== previousRunId,
      planPreserved: previousPlanIds.every(id => result.runSupervisorState.plan.some(item => item.id === id)),
      priorDeliverySeen: subagentModel.invocationStats.slice(priorInvocations).some(stat => stat.priorDeliverySeen),
    };
  }
  return extractResult(result, inputs, subagentModel, followUp);
}

function extractResult(
  result: OrchestratorStateType,
  inputs: Record<string, unknown>,
  subagentModel: ProbeSubagentModel,
  followUp: { previousIterations: number; freshRun: boolean; planPreserved: boolean; priorDeliverySeen: boolean } | null,
): Record<string, unknown> {
  const routeMode = routeModeFromResult(result);
  const finalRoute = routeMode === 'answer' ? 'answer' : 'delegate';
  const messages = result.messages;
  const visibleMessages = messages.filter((message) => {
    const pinpawo = message?.additional_kwargs?.pinpawo;
    return !pinpawo || typeof pinpawo !== 'object' || !('lane' in pinpawo);
  });
  const lastMsg = visibleMessages.at(-1);
  const latestAnnounce = messages
    .flatMap((message) => {
      const announce = readFixtureDelivery(message);
      return announce ? [announce] : [];
    })
    .at(-1);
  const runDelegationSummaries = readRunDelegationSummaries(result);
  const activeDelegation = readTaskActiveDelegation(result);
  const observedRunDelegations = runDelegationSummaries.filter((delegation) =>
    delegation?.status === 'progress' || delegation?.status === 'completed'
  );
  const latestObservedDelegation = observedRunDelegations.at(-1);

  // Count replay independently of whether it belongs to this work item.
  // Keep the text probe for private replies that unexpectedly lost their scope.
  const executions = readCapabilityExecutions(messages);
  const invocationStats = subagentModel.invocationStats;
  const firstTaskMarker = Array.isArray(inputs.subagent_responses) && typeof inputs.subagent_responses[0] === 'string'
    ? inputs.subagent_responses[0]
    : null;
  const privateMessageLeak = invocationStats.some(stat =>
    stat.privateMessages.some(message => !isPriorWorkerReply(message, stat.delegationId, executions))
    || (firstTaskMarker && stat.untaggedReplies.some(text => text.includes(firstTaskMarker))));
  const carryoverSeen = invocationStats.some(stat => stat.privateMessages.length > 0);

  return {
    route: finalRoute,
    mode: routeMode,
    phase: latestAnnounce || observedRunDelegations.length > 0 || activeDelegation?.status === 'awaiting_decision'
      ? 'after_subagent'
      : 'initial_request',
    reply: lastMsg ? readMessageText(lastMsg) : '',
    delegation_count: executions.length,
    delegation_statuses: runDelegationSummaries.map((item) => item.status),
    latest_announce_kind: latestObservedDelegation?.status
      ?? (activeDelegation?.status === 'awaiting_decision' ? 'progress' : null),
    latest_announce_lane: latestAnnounce?.sourceLane ?? latestObservedDelegation?.lane ?? activeDelegation?.lane ?? null,
    subagent_invocation_count: invocationStats.length,
    private_message_leak: privateMessageLeak,
    carryover_seen: carryoverSeen,
    follow_up_run_count: followUp ? 1 : 0,
    follow_up_previous_iterations: followUp?.previousIterations ?? null,
    follow_up_fresh_run: followUp?.freshRun ?? null,
    follow_up_plan_preserved: followUp?.planPreserved ?? null,
    follow_up_prior_delivery_seen: followUp?.priorDeliverySeen ?? null,
  };
}

function exactFieldEvaluator(field: string, expectedField: string) {
  return ({ outputs, referenceOutputs }) => {
    const actual = outputs?.[field];
    const expected = referenceOutputs?.[expectedField];
    if (typeof expected === 'undefined') {
      return { key: `${field}_correct`, score: 1, comment: `No ${expectedField} specified` };
    }
    return {
      key: `${field}_correct`,
      score: actual === expected ? 1 : 0,
      comment: actual === expected
        ? `Correct: ${String(actual)}`
        : `Expected ${field} ${String(expected)}, got ${String(actual)}`,
    };
  };
}

function delegationCountEvaluator({ outputs, referenceOutputs }) {
  const expected = typeof referenceOutputs?.expected_delegation_count === 'number'
    ? referenceOutputs.expected_delegation_count
    : 1;
  const count = outputs?.delegation_count;
  return {
    key: 'delegation_count_correct',
    score: count === expected ? 1 : 0,
    comment: count === expected
      ? `Correct: ${String(count)} delegation(s)`
      : `Expected ${expected} subagent delegation(s), got ${String(count)}`,
  };
}

async function ensureDataset() {
  if (process.env.SKIP_DATASET_SYNC === '1') {
    console.log(`Using existing LangSmith dataset "${DATASET_NAME}" (SKIP_DATASET_SYNC=1).`);
    return;
  }

  const client = new Client();
  try {
    const existing = await client.readDataset({ datasetName: DATASET_NAME });
    if (existing) {
      await client.deleteDataset({ datasetId: existing.id });
    }
  } catch {}

  const dataset = await client.createDataset(DATASET_NAME, {
    description: 'End-to-end orchestrator flow eval with real route model and mocked subagent model.',
  });
  for (const example of examples) {
    await client.createExample({
      dataset_id: dataset.id,
      inputs: example.inputs,
      outputs: example.outputs,
      metadata: { name: example.name },
    });
  }
}

async function main() {
  if (!LLM_API_KEY) throw new Error('Missing LLM_API_KEY — set env var or configure ~/.pinpawo/config.json');
  await ensureDataset();
  console.log(`Running orchestrator flow mock-subagent evaluation against "${DATASET_NAME}"...`);
  console.log(`Route model: ${LLM_MODEL} @ ${LLM_BASE_URL}`);
  console.log('');

  const results = await evaluate(target, {
    data: DATASET_NAME,
    evaluators: [
      exactFieldEvaluator('route', 'expected_route'),
      exactFieldEvaluator('mode', 'expected_mode'),
      exactFieldEvaluator('phase', 'expected_phase'),
      exactFieldEvaluator('latest_announce_kind', 'expected_latest_announce_kind'),
      exactFieldEvaluator('latest_announce_lane', 'expected_latest_announce_lane'),
      exactFieldEvaluator('private_message_leak', 'expected_private_message_leak'),
      exactFieldEvaluator('carryover_seen', 'expected_carryover_seen'),
      ...['follow_up_run_count', 'follow_up_previous_iterations', 'follow_up_fresh_run', 'follow_up_plan_preserved', 'follow_up_prior_delivery_seen']
        .map(field => exactFieldEvaluator(field, `expected_${field}`)),
      delegationCountEvaluator,
    ],
    experimentPrefix: 'orchestrator-flow-mock-subagent',
    maxConcurrency: 1,
  });

  const rows = results.results;
  const keys = [
    'route_correct',
    'mode_correct',
    'phase_correct',
    'latest_announce_kind_correct',
    'latest_announce_lane_correct',
    'private_message_leak_correct',
    'carryover_seen_correct',
    'follow_up_run_count_correct',
    'follow_up_previous_iterations_correct',
    'follow_up_fresh_run_correct',
    'follow_up_plan_preserved_correct',
    'follow_up_prior_delivery_seen_correct',
    'delegation_count_correct',
  ];
  console.log('\n=== Evaluation complete ===');
  for (const key of keys) {
    const scores = rows.flatMap((row) => row.evaluationResults.results.filter((item) => item.key === key));
    const passed = scores.filter((item) => item.score === 1).length;
    console.log(`${key}: ${passed}/${scores.length} passed, ${scores.length - passed} failed.`);
  }
  for (const row of rows) {
    const failedScores = row.evaluationResults.results.filter((item) => keys.includes(item.key) && item.score !== 1);
    if (failedScores.length === 0) continue;
    const knownIssue = typeof row.example.outputs?.known_issue === 'string'
      ? ` [KNOWN ISSUE: ${row.example.outputs.known_issue}]`
      : '';
    console.log(`  - ${row.example.metadata?.name ?? row.example.id}${knownIssue}: ${failedScores.map((item) => item.comment).join(' | ')}`);
  }
  console.log('View results in LangSmith dashboard.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error); process.exit(1); });
}
