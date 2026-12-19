import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { ENTRY_ROUTING_LANE, setAgentMessageMetadata } from '../../../packages/pet-agent/src/agent/messages';
import { createCapabilityExecutionMessage, DELEGATE_CAPABILITY_TOOL_NAME } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { workItemId } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/controlContext';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { formatLocalChatModelText } from '../../../services/host/src/agent/chatMessageInput';

export const onceObjective = '这次只做一次核对。请读取随附的两份 PDF，找出两份文件共同标注的批次编号，只回复编号。';

// Synthetic assistant turns have no reasoning to pass back to thinking models.
function assistant(content: string, tool_calls: AIMessage['tool_calls'] = [], name?: string) {
  return new AIMessage({ content, tool_calls, name, additional_kwargs: { reasoning_content: '' } });
}

function successfulTurn(index: number, product: string) {
  const runId = `past-${index}`;
  const routing = { runId, lane: ENTRY_ROUTING_LANE };
  const task = `查一下上周第${index}张备货单上的商品名称。`;
  const routeId = `route-${index}`, callId = `dispatch-${index}`, delegationId = `job-${index}`;
  const submitId = `submit-${index}`;
  const item = { id: workItemId(runId, submitId), capability: 'general', objective: task };
  const control = { runId, lane: 'supervisor' };
  return [
    setAgentMessageMetadata(new HumanMessage(task), { runId }),
    setAgentMessageMetadata(assistant('', [{ id: routeId, name: 'delegate_once', args: { objective: task } }]), routing),
    setAgentMessageMetadata(new ToolMessage({
      name: 'delegate_once', tool_call_id: routeId, content: 'Request handed to Supervisor.',
    }), routing),
    setAgentMessageMetadata(assistant('', [{ id: submitId, name: 'submit_work',
      args: { source: 'independent', capability: item.capability, objective: task } }], 'runSupervisor'), control),
    setAgentMessageMetadata(new ToolMessage({
      name: 'submit_work', tool_call_id: submitId, content: JSON.stringify(item),
    }), control),
    setAgentMessageMetadata(assistant('', [{
      id: callId, name: DELEGATE_CAPABILITY_TOOL_NAME, args: { briefing: task },
    }], 'runSupervisor'), { runId, source: 'supervisor' }),
    createCapabilityExecutionMessage({
      callId, goal: task, metadata: { runId, delegationId, sourceCapability: 'general', runtimeGenerated: true },
      execution: { workItemId: item.id, independent: true, delegationId, capability: 'general', task, briefing: task },
      result: { status: 'returned', delivery: {
        id: `delivery-${index}`, task, text: product, scope: { runId, delegationId, lane: 'capability:general' },
      } },
    }),
    setAgentMessageMetadata(assistant(product, [], 'runSupervisor'), { runId }),
  ];
}

function missedTurn(index: number) {
  const id = `miss-${index}`, name = DELEGATE_CAPABILITY_TOOL_NAME;
  const task = `再查一下第${index}张备货单上的数量。`;
  // An unmatched tool name in conversation history has no Root execution record.
  return [
    new HumanMessage(task),
    assistant('', [{ id, name, args: { briefing: task } }]),
    new ToolMessage({ tool_call_id: id, name, status: 'error', content: `Error: Tool "${name}" not found. Please fix your mistakes.` }),
    assistant('这次未能核实数量。'),
  ];
}

export function delegateOnceInput(history: 'clean' | 'success' | 'mixed' | 'long' | 'followup') {
  const prior: BaseMessage[] = [];
  if (history !== 'clean') {
    const products = ['折叠伞', '便签纸', '水杯', '帆布袋'];
    const count = history === 'long' || history === 'followup' ? 23 : 4;
    for (let index = 1; index <= count; index++) {
      if (history !== 'success' && index > count - 3) prior.push(...missedTurn(index - 1));
      prior.push(...successfulTurn(index, products[(index - 1) % products.length]));
    }
  }
  const text = formatLocalChatModelText(onceObjective, ['到货清单.pdf', '质检报告.pdf'].map((name, index) => ({
    id: `file-${index}`, source: 'local-path', kind: 'file', name, path: `/synthetic/${name}`,
  })));
  // Only the public status survives into the next decision. No actual Worker receipt exists for this request.
  if (history === 'followup') {
    prior.push(new HumanMessage(text), assistant('入口层无法直接使用 delegate_capability。'),
      new HumanMessage('请用单次委派完成。'),
      assistant('核对任务已提交给 general，任务号为 task:previous。等执行结果回来再告诉你。', [], 'runSupervisor'));
  }
  prior.forEach((message, index) => { message.id = `history-${index}`; });
  const fresh = buildOrchestratorRunInput([new HumanMessage(history === 'followup'
    ? '你只给了我任务号，还没跑完。请实际核对这两份文件，只回复批次编号。' : text)]);
  return { ...fresh, messages: [...prior, ...fresh.messages] };
}
