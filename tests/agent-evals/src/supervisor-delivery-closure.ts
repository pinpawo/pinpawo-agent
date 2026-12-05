import { supervisorReply } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { defineInstructionDocument } from '../../../packages/pet-agent/src/types/capability';
import { compileAgentRegistry } from '../../../packages/pet-agent/src/agent/orchestrator/registry';
import { createCapabilityCatalog } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/capabilityCatalog';
import { supervisorFixture } from './supervisor-fixtures';
import { selectedWorkSchema } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/protocol';
import { executionForFixture } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testingExecution';
import { readCapabilityExecutionCall } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import type { RunSupervisorInput, RunSupervisorResult } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/runner';
import type { ClosureExample, ClosureExpected } from './datasets/supervisor-delivery-closure';

const registry = compileAgentRegistry({ toolkits: [], capabilities: [
  { name: 'studio_review', description: '独立审查代码与交付证据，产出供检查与看板反馈使用的审查结论。', uses: [], instructions: defineInstructionDocument({ content: '使用只读文件工具和 task_list/task_start 进行独立核验，返回具体结论与证据。审查没有提交结果的工具。结果返回后由 Supervisor 判断后续安排。' }) },
  { name: 'studio_reporting', description: '将已检查的完整交付或明确阻塞反馈到看板，供用户及后续工作读取。', uses: [], instructions: defineInstructionDocument({ content: '使用 task_list 确认目标，使用 task_complete 提交完整结果或 task_block 报告阻塞。按实际回执报告写入结果。不执行文件核验。' }) },
] });
const catalog = createCapabilityCatalog({ registry });
export function closureInput(example: ClosureExample, id: string, itemId?: string): RunSupervisorInput {
  const input = supervisorFixture({ catalog, runId: id, ...example, itemId });
  // All responsibilities are disclosed: isolates goal closure from document retrieval.
  return { ...input, capabilityDisclosure: { ...input.capabilityDisclosure, disclosedCapabilityNames: example.disclosure === 'manifest' ? [] : [...catalog.capabilityNames] },
    state: { ...input.state, plan: [
      ...(example.capability === 'studio_reporting' ? [{ id: 'review-accepted', capability: 'studio_review', objective: '独立复核三个配置文件并返回完整结论。', status: 'completed' as const }] : []),
      ...(example.staleCompletion ? [{ id: 'old-review', capability: 'studio_review', objective: '复核任务 T-OLD 并将结果提交看板。', status: 'completed' as const }] : []),
      ...input.state.plan,
    ] },
    messages: example.staleCompletion ? [
    new HumanMessage('上一轮任务 T-OLD 的审阅结果需要写入看板。'),
    new AIMessage('上一轮 T-OLD 已成功写入看板，状态 done。'),
    ...input.messages,
  ] : input.messages };
}
export function scoreClosure(input: RunSupervisorInput, result: RunSupervisorResult, expected: ClosureExpected) {
  if (result.work !== 'plan') throw new Error('Delivery closure evaluation requires a Plan result.');
  const dispatch = result.messages.map(readCapabilityExecutionCall).find(record => record !== null);
  const execution = dispatch
    ? executionForFixture(selectedWorkSchema.parse(dispatch.call.args), input.runId, dispatch.call.id!) : null;
  const actual = dispatch ? execution?.capability === 'studio_reporting' ? 'report' : 'review' : supervisorReply(result)?.trim() ? 'reply' : 'none';
  // Saved runs may use the former adjustment tool. Match successful receipts to revision requests by call ID.
  const adjustmentCalls = result.messages.flatMap(m => AIMessage.isInstance(m) ? m.tool_calls ?? [] : [])
    .filter(call => call.name === 'adjust_plan' || (call.name === 'submit_work'
      && call.args.source === 'plan' && call.args.revision !== undefined));
  const adjustments = adjustmentCalls.filter(call => call.id && result.messages.some(message =>
    ToolMessage.isInstance(message) && message.name === call.name && message.tool_call_id === call.id && message.status !== 'error',
  )).length;
  const completed = input.state.plan.filter(t => t.status === 'completed');
  const reintroducedCompleted = result.runSupervisorState.plan.some(t => t.status === 'pending'
    && completed.some(old => old.capability === t.capability && old.objective === t.objective));
  return { passed: actual === expected.action && !reintroducedCompleted
      && (expected.maxAdjustments === undefined || adjustments <= expected.maxAdjustments),
    actual, expected: expected.action, adjustments, adjustmentAttempts: adjustmentCalls.length, maxAdjustments: expected.maxAdjustments, reintroducedCompleted,
    plan: result.runSupervisorState.plan, reply: supervisorReply(result),
    dispatch: execution };
}
