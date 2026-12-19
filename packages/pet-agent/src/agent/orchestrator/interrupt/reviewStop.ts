import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata, setAgentMessageMetadata, type AgentMessageMetadata } from '../../messages';
import { readCapabilityExecutions } from '../executionMessages';
import { withReplyDeliverables } from '../replyDeliverables';
import type { OrchestratorStateType } from '../state';

export type ReviewStopDecision = 'reject' | 'cancel';

/** A completed review outcome, never a resumable interrupt or graph state. */
export function buildReviewStopMessage(decision: ReviewStopDecision, metadata: AgentMessageMetadata = {}) {
  const message = new AIMessage({
    content: decision === 'reject'
      ? '你拒绝了本次操作，操作未执行，本轮已结束。'
      : '你取消了本次审批，操作未执行，本轮已结束。',
  });
  setAgentMessageMetadata(message, { ...metadata, runtimeGenerated: true, reviewDecision: decision });
  return message;
}

export function readReviewStopDecision(message: BaseMessage | undefined): ReviewStopDecision | null {
  if (!message || !AIMessage.isInstance(message)) return null;
  const metadata = getAgentMessageMetadata(message);
  return metadata.runtimeGenerated === true
    && (metadata.reviewDecision === 'reject' || metadata.reviewDecision === 'cancel')
    ? metadata.reviewDecision : null;
}

/** Stop on a declined action without implying that siblings were rolled back. */
export function buildDelegationStop(
  state: Pick<OrchestratorStateType, 'runId' | 'runSupervisorState'>, messages: BaseMessage[],
) {
  const { runId, runSupervisorState } = state;
  const attempts = readCapabilityExecutions(messages).filter(e => e.metadata.runId === runId);
  const declined = attempts.find(e => e.result.reviewDecision);
  if (!declined?.result.reviewDecision) return null;
  const reply = buildReviewStopMessage(declined.result.reviewDecision, { runId });
  const current = new Map(runSupervisorState.plan.filter(i => i.status !== 'superseded').map(i => [i.id, i]));
  const items = new Map(attempts.filter(({ execution }) => {
    const item = current.get(execution.workItemId);
    return item?.capability === execution.capability && item.objective === execution.task;
  }).map(entry => [entry.execution.workItemId, entry]));
  if (items.size <= 1) return reply;
  const lines = [...items.values()].map(({ execution, result }) => {
    const task = execution.task;
    if (result.reviewDecision) {
      const action = result.reviewDecision === 'reject' ? '已拒绝' : '已取消';
      return `- ${task}（审批${action}，该操作未执行）`;
    }
    return result.delivery ? `- ${task}（已返回结果）\n${result.delivery.text}` : `- ${task}（未收到交付结果）`;
  });
  reply.content = ['本轮已结束，各项处理情况如下。', ...lines].join('\n\n');
  return withReplyDeliverables(reply, messages, runSupervisorState, runId);
}
