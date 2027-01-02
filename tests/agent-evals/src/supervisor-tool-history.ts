import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { closureInput } from './supervisor-delivery-closure';
import { supervisorDeliveryClosureDataset } from './datasets/supervisor-delivery-closure';
import { getAgentMessageMetadata, setAgentMessageMetadata } from '../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutionPairs } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';

export type HistoryMode = 'entry' | 'boundary' | 'resume';
export type HistoryVariant = 'current' | 'projection';
export function toolHistoryInput(mode: HistoryMode, count: number, id: string) {
  const example = supervisorDeliveryClosureDataset.cases.find(c => c.name === (mode === 'boundary' ? 'pending-report' : 'entry-split'))!;
  const input = closureInput(example.input, id);
  const history: BaseMessage[] = [];
  for (let i = 0; i < count; i++) {
    const previous = closureInput({
      goal: `复核历史任务 H-${i} 的配置。`, capability: 'studio_review',
      task: `独立复核历史任务 H-${i}，返回审阅结论。`,
      evidence: `历史任务 H-${i} 的配置已核验，结论通过。文件 scripts 与构建入口一致。`,
    }, `history-${i}`, `history-task-${i}`);
    history.push(...previous.messages.slice(1));
  }
  if (mode === 'resume') {
    return { input: { ...input, mode: 'boundary' as const,
      workQueue: { ...input.workQueue, items: [
        { id: 'fixture-1', capability: 'studio_review', objective: '独立核验三个配置文件并返回审阅结论。', status: 'pending' as const },
        { id: 'fixture-2', capability: 'studio_reporting', objective: '提交 T-NEW 的完整审阅结论。', status: 'pending' as const },
      ] },
      messages: [...history, ...input.messages, new HumanMessage('继续')],
    }, expected: example.expected };
  }
  return { input: { ...input, messages: [...history, ...input.messages] }, expected: example.expected };
}

/** Project only settled Root pairs. A live attempt may reuse the same call ID. */
export function projectHistoryEvidence(messages: readonly BaseMessage[]): BaseMessage[] {
  const historical = new Set<BaseMessage>(readCapabilityExecutionPairs(messages)
    .flatMap(({ callMessage, resultMessage }) => [callMessage, resultMessage]));
  return messages.map(message => {
    if (!historical.has(message)) return message;
    if (AIMessage.isInstance(message) && message.tool_calls?.length === 1) {
      const call = message.tool_calls[0];
      return setAgentMessageMetadata(new HumanMessage({ id: message.id, content: JSON.stringify({
        type: 'capability_execution_record', authority: 'none', source: 'root_history',
        callId: call.id, dispatch: call.args, content: message.content,
      }) }), getAgentMessageMetadata(message));
    }
    if (ToolMessage.isInstance(message)) {
      return setAgentMessageMetadata(new HumanMessage({ id: message.id, content: JSON.stringify({
        type: 'capability_execution_result', authority: 'none', source: 'root_history',
        callId: message.tool_call_id, status: message.status, content: message.content,
      }) }), getAgentMessageMetadata(message));
    }
    return message;
  });
}
