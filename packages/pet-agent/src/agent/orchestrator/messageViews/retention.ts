import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  getAgentMessageLane,
  getAgentMessageMetadata,
  getAgentMessageRunId,
  mainConversationMessages,
  toolProtocolSafeMessages,
} from '../../messages';
import { currentIndependentReceipt, readCapabilityExecutionPairs } from '../executionMessages';
import { replyDeliverableExecutions } from '../replyDeliverables';
import { workItemId } from '../runSupervisor/controlContext';
import type { OrchestratorStateType } from '../state';

// Keep examples by complete run. A suffix of individual messages can leave
// a dispatch without the submission that made it legal.
const HISTORY_RUN_LIMIT = 4;

/** Closed control pairs only. Discovery receipts refer to run-local disclosure,
 * and rejected attempts or private model text are not examples to replay. */
export function previousSupervisorWork(messages: readonly BaseMessage[], currentRunId: string) {
  const runs = new Map<string, { controls: BaseMessage[]; plan: boolean; independent?: string; complete: boolean }>();
  const executions = new Map(readCapabilityExecutionPairs(messages)
    .map(pair => [pair.callMessage, pair.record] as const));
  for (const call of executions.keys()) {
    const runId = getAgentMessageRunId(call)!;
    if (runId !== currentRunId && !runs.has(runId)) runs.set(runId, { controls: [], plan: false, complete: true });
  }
  for (const [i, message] of messages.entries()) {
    if (!AIMessage.isInstance(message)) continue;
    const runId = getAgentMessageRunId(message);
    if (!runId) continue;
    const run = runs.get(runId);
    if (!run) continue;
    const record = executions.get(message);
    if (record) {
      if (record.kind !== 'executed') {
        run.complete = false;
      } else if (record.execution.independent) {
        if (run.independent !== record.execution.workItemId) run.complete = false;
        run.independent = undefined;
      } else if (!run.plan) {
        run.complete = false;
      }
      continue;
    }
    if (getAgentMessageLane(message) !== 'supervisor' || message.tool_calls?.length !== 1) continue;
    const [call] = message.tool_calls;
    const receipt = messages[i + 1];
    if (!call.id || !ToolMessage.isInstance(receipt) || getAgentMessageLane(receipt) !== 'supervisor'
      || getAgentMessageRunId(receipt) !== runId || receipt.tool_call_id !== call.id
      || receipt.name !== call.name || receipt.status === 'error') continue;
    if (call.name === 'submit_work' && call.args.source === 'independent') {
      run.independent = workItemId(runId, call.id);
    } else if (call.name === 'adjust_plan' || (call.name === 'submit_work' && call.args.source === 'plan')) {
      run.plan = true;
    } else if (call.name !== 'review_current') continue;
    run.controls.push(message, receipt);
  }
  const recent = [...runs].filter(([, run]) => run.complete && !run.independent).slice(-HISTORY_RUN_LIMIT);
  return {
    runIds: recent.map(([runId]) => runId),
    controls: new Set(recent.flatMap(([, run]) => run.controls)),
  };
}

/** Only read-only examples survive into the next run, never discovery or failed attempts. */
export function staleSupervisorMessageIds(messages: readonly BaseMessage[], currentRunId: string) {
  const { controls } = previousSupervisorWork(messages, currentRunId);
  return messages.flatMap(message => message.id
    && getAgentMessageLane(message) === 'supervisor' && getAgentMessageRunId(message) !== currentRunId
    && !controls.has(message) ? [message.id] : []);
}

export function compactionWorkItemIds(
  state: Pick<OrchestratorStateType, 'messages' | 'runSupervisorState' | 'runId'>,
) {
  const ids = state.runSupervisorState.plan
    .filter(task => task.status !== 'completed' && task.status !== 'superseded').map(task => task.id);
  const independent = currentIndependentReceipt(state.messages, state.runId);
  if (independent) ids.push(independent.workItemId);
  const replies = replyDeliverableExecutions(state.messages, state.runSupervisorState, state.runId, { includeIndependent: true });
  ids.push(...replies.map(({ execution }) => execution.workItemId));
  return ids;
}

export const CONTEXT_COMPACTION_MESSAGE_NAME = 'context_compaction';
const DEFAULT_KEEP_MESSAGES = 10;

export type ContextCompactionOptions = {
  /** Preserve all live controls even if their main records are summarized. */
  currentRunId?: string;
  /** Call/result records needed for review, the current independent return, or final reply attachments. */
  preserveWorkItemIds?: readonly string[];
  keepMessages?: number;
};

export function isContextCompactionMessage(message: BaseMessage): boolean {
  return message.name === CONTEXT_COMPACTION_MESSAGE_NAME
    || getAgentMessageMetadata(message).source === CONTEXT_COMPACTION_MESSAGE_NAME;
}

export function selectMessagesToKeep(
  messages: readonly BaseMessage[],
  options: ContextCompactionOptions = {},
): BaseMessage[] {
  const { currentRunId, preserveWorkItemIds = [] } = options;
  const keepMessages = options.keepMessages ?? DEFAULT_KEEP_MESSAGES;
  const candidates = messages.filter((message) => !isContextCompactionMessage(message));
  const recentMessages = new Set(mainConversationMessages(candidates).slice(-Math.max(1, keepMessages)));
  const pairs = readCapabilityExecutionPairs(candidates);
  const preservedMessages = new Set<BaseMessage>(pairs.flatMap(({ record, callMessage, resultMessage }) => {
    const { workItemId } = record.kind === 'executed' ? record.execution : record;
    return preserveWorkItemIds.includes(workItemId) ? [callMessage, resultMessage] : [];
  }));
  const selected = candidates.filter((message) => {
    if (recentMessages.has(message) || preservedMessages.has(message)) return true;
    return Boolean(getAgentMessageMetadata(message).lane);
  });
  const safeMain = new Set(toolProtocolSafeMessages(selected.filter((message) => !getAgentMessageMetadata(message).lane)));
  // Retire all historical controls for a run when any of its executions
  // leaves main. A partial example can misrepresent the order of operations.
  const retired = new Set(pairs.filter(({ callMessage, resultMessage }) =>
    !safeMain.has(callMessage) || !safeMain.has(resultMessage)).map(({ callMessage }) => getAgentMessageRunId(callMessage)));
  return selected.filter(message => {
    const lane = getAgentMessageMetadata(message).lane;
    if (lane === 'supervisor' && currentRunId && getAgentMessageRunId(message) !== currentRunId) {
      return !retired.has(getAgentMessageRunId(message));
    }
    return lane || safeMain.has(message) || preservedMessages.has(message);
  });
}
