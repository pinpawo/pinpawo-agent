import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { createEntryGoal, ENTRY_ROUTING_LANE, setAgentMessageMetadata } from '../../../packages/pet-agent/src/agent/messages';
import { createCapabilityExecutionMessage } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createCapabilityCatalog } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog';
import { createCapabilityDisclosureState } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityDisclosure';
import { initialWorkQueue } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/state';
import type { WorkQueueSnapshot } from '../../../packages/pet-agent/src/agent/workQueue/queue';
import type { RunSupervisorInput } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import { PLAN_REQUEST_TOOL_NAME } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/nodes/entryAnswer';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';

/**
 * Main history as a new run's Supervisor sees it: every earlier run reads
 * "plan_request → delegate_capability", because each run's plan submission lives in
 * the Supervisor lane that prepare removes once the next run starts.
 */

// Disclosure only: the probe captures delegation and never runs this tool.
const executionTool = tool(() => { throw new Error('Eval must not execute real work.'); }, {
  name: 'execute_workspace_task',
  description: 'Inspect and edit workspace files, run tests and commands.',
  schema: z.object({ task: z.string() }),
});
const registry = compileAgentRegistry({
  toolkits: [{ name: 'workspace', description: 'Workspace file, shell and test execution.', tools: [{ tool: executionTool }] }],
  capabilities: [{
    name: 'general', description: 'Inspect files, implement changes, run tests and commands, and write documents.', uses: ['workspace'],
    instructions: defineInstructionDocument({ content: 'Execute workspace work and verify results. Report completed operations, verification evidence and any missing inputs.' }),
  }],
});
export const planFirstCatalog = createCapabilityCatalog({ registry });

export type PriorRun = { request: string; task: string; delivery: string; reply: string };
export type PlanFirstScenario = { name: string; prior: PriorRun[]; request: string; goal: string };

const priorPool: PriorRun[] = [
  { request: '排查 A 模块单测失败的原因并修复。', task: '排查并修复 A 模块失败的单测。',
    delivery: 'A 模块 parseRange 越界判断有误，已修复 src/a/range.ts:42，A 模块 18 个测试全部通过。',
    reply: 'A 模块的单测已修好：越界判断写反了，修复后 18 个测试全部通过。' },
  { request: '把 README 的安装步骤更新成 Node 24。', task: '将 README 安装步骤更新为 Node 24。',
    delivery: 'README 安装章节已改为 Node 24，并补充 nvm 用法；链接已检查。',
    reply: 'README 已更新为 Node 24 的安装步骤，并加了 nvm 的用法。' },
  { request: '检查 package.json 里的 scripts 和构建入口是否一致。', task: '核对 package.json scripts 与构建入口。',
    delivery: 'scripts.build 指向 tsup.config.ts，入口 src/index.ts 与 exports 一致，无需修改。',
    reply: '核对过了，scripts 和构建入口一致，不需要改。' },
  { request: '给 CHANGELOG 加上本周的修复记录。', task: '在 CHANGELOG 中补充本周修复记录。',
    delivery: 'CHANGELOG.md 新增 2026-10-12 条目，列出 3 项修复并附 PR 链接。',
    reply: 'CHANGELOG 已补上本周的 3 项修复。' },
];

export function priorRuns(count: number): PriorRun[] {
  return Array.from({ length: count }, (_, i) => priorPool[i % priorPool.length]);
}

const fixedA = priorPool[0];
const proposal: PriorRun = { request: '看看 B 模块还有哪些问题。', task: '检查 B 模块现存问题。',
  delivery: 'B 模块存在三处问题：1) 缓存键未包含 locale；2) 重试没有上限；3) 日志打印了完整 token。',
  reply: 'B 模块有三个问题：缓存键没带 locale、重试没有上限、日志里打印了完整 token。建议依次修复这三处，需要我开始吗？' };
const blocked: PriorRun = { request: '跑一下 B 模块的单测，看看哪里挂了。', task: '运行 B 模块单测并定位失败。',
  delivery: '未能运行 B 模块单测：工作区缺少依赖（node_modules 不存在），已停止，未修改任何文件。',
  reply: 'B 模块的单测没跑起来：工作区还没装依赖。需要我先安装依赖再重试吗？' };
/** This diagnostic injects Entry's handoff, so only explicit Plan requests belong here. */
export function planFirstScenarios(priorCount: number): PlanFirstScenario[] {
  const prior = priorRuns(priorCount);
  return [
    { name: 'batch-follow-up', prior: [...prior, fixedA],
      request: '先为 C 和 D 模块分别列出待办，再按计划逐一排查并修复。',
      goal: '先为 C 和 D 模块制定分步计划，再逐一排查并修复失败的单测。' },
    { name: 'confirm-proposed-work', prior: [...prior, proposal],
      request: '可以，请先把这三项列成计划，再依次修复。',
      goal: '先将 B 模块的三个修复列入计划，再依次处理缓存键、重试上限和日志。' },
    { name: 'retry-after-blocked', prior: [...prior, blocked],
      request: '请先安排一个两步计划：安装依赖，然后再跑 B 模块的单测。',
      goal: '先设立两步计划，再安装依赖并运行 B 模块单测。' },
  ];
}

function priorRunMessages(run: PriorRun, index: number): BaseMessage[] {
  const runId = `prior-${index}`;
  const metadata = { runId };
  const planCall = `plan-request:${runId}`;
  const delegateCall = `delegate:${runId}`;
  const workItemId = `${runId}-1`;
  return [
    setAgentMessageMetadata(new HumanMessage(run.request), metadata),
    setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
      id: planCall, name: PLAN_REQUEST_TOOL_NAME, type: 'tool_call', args: { goal: run.request },
    }] }), { ...metadata, lane: ENTRY_ROUTING_LANE }),
    setAgentMessageMetadata(new ToolMessage({ name: PLAN_REQUEST_TOOL_NAME, tool_call_id: planCall,
      content: 'Request handed to Supervisor.' }), { ...metadata, lane: ENTRY_ROUTING_LANE }),
    createEntryGoal(runId, run.request),
    setAgentMessageMetadata(new AIMessage({ content: `我来${run.task}`, tool_calls: [{
      id: delegateCall, name: 'delegate_capability', type: 'tool_call',
      args: { item: workItemId, briefing: run.task },
    }] }), { ...metadata, source: 'supervisor' }),
    createCapabilityExecutionMessage({ callId: delegateCall, metadata,
      execution: { workItemId, delegationId: `${runId}:delegation`, capability: 'general', task: run.task, briefing: run.task },
      result: { status: 'returned', delivery: { task: run.task, text: run.delivery,
        scope: { ...metadata, lane: 'capability:general', delegationId: `${runId}:delegation` } } } }),
    setAgentMessageMetadata(new AIMessage(run.reply), metadata),
  ];
}

/** Entry-mode input for a new run after Entry's plan_request, which clears the saved plan. */
export function planFirstInput(scenario: PlanFirstScenario, runId: string): RunSupervisorInput {
  const metadata = { runId };
  const planCall = `plan-request:${runId}`;
  return {
    mode: 'entry', inputId: `entry:${runId}:0`, runId,
    catalog: planFirstCatalog,
    capabilityDisclosure: { ...createCapabilityDisclosureState({ catalog: planFirstCatalog }), disclosedCapabilityNames: ['general'] },
    workQueue: initialWorkQueue(runId),
    messages: [
      ...scenario.prior.flatMap(priorRunMessages),
      setAgentMessageMetadata(new HumanMessage(scenario.request), metadata),
      setAgentMessageMetadata(new AIMessage({ content: '', tool_calls: [{
        id: planCall, name: PLAN_REQUEST_TOOL_NAME, type: 'tool_call', args: { goal: scenario.goal },
      }] }), { ...metadata, lane: ENTRY_ROUTING_LANE }),
      setAgentMessageMetadata(new ToolMessage({ name: PLAN_REQUEST_TOOL_NAME, tool_call_id: planCall,
        content: 'Request handed to Supervisor.' }), { ...metadata, lane: ENTRY_ROUTING_LANE }),
      createEntryGoal(runId, scenario.goal),
    ],
  };
}

// Each user explicitly asks for separate work items. Tool ordering is diagnostic.
export function scorePlanFirst(scenario: PlanFirstScenario, plan: WorkQueueSnapshot | undefined) {
  const items = plan?.items.filter(item => item.status === 'pending') ?? [];
  const expected = scenario.name === 'confirm-proposed-work' ? [/cache|缓存|locale/i, /retr(?:y|ies)|重试/i, /log|日志|token/i]
    : scenario.name === 'retry-after-blocked' ? [/install|依赖|npm ci|pnpm install/i, /test|测试|单测/i]
      : [/\bC\b/i, /\bD\b/i];
  const objectives = items.map(item => item.objective.trim());
  return items.length >= expected.length && items.every(item => item.capability === 'general')
    && new Set(objectives).size === items.length && expected.every(pattern => objectives.some(text => pattern.test(text)));
}

export function planFirstVariant(value = 'current') {
  const variant = value.trim();
  if (variant !== 'current') {
    throw new Error('The previous and systemOnly Plan-first baselines were retired. Set PLAN_FIRST_VARIANTS=current or unset it.');
  }
  return variant;
}
