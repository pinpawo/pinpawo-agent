import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { parseDeliverables, type Deliverable } from '@pinpawo/agent-contracts';
import { readCapabilityExecutionPairs } from './executionMessages';
import type { OrchestratorStateType } from './state';

type ReplyState = Pick<OrchestratorStateType, 'workQueue' | 'workQueueRunId' | 'runId'>;

// Keep the last actual attempt per item, in publication order. Compaction
// can preserve the file sources before the final reply selects its attachments.
export function latestDeliverablePairs(pairs: ReturnType<typeof readCapabilityExecutionPairs>, runId: string) {
  const executions = pairs.flatMap(({ metadata, record, callMessage, resultMessage }) =>
    metadata.runId === runId && record.kind === 'executed'
      ? [{ callMessage, resultMessage, execution: record.execution, result: record.result }] : []);
  const latest = new Map(executions.map(pair => [pair.execution.workItemId, pair]));
  return executions.filter(pair => latest.get(pair.execution.workItemId) === pair
    && pair.result.status === 'returned' && pair.result.deliverables?.length);
}

export function selectReplyDeliverables(
  messages: readonly BaseMessage[],
  state: ReplyState,
): Deliverable[] {
  const { workQueue, workQueueRunId, runId } = state;
  if (!workQueue || workQueueRunId !== runId) return [];
  // A real delivery is usable even before the Supervisor checks the item off.
  const active = new Map(workQueue.items.filter(item => item.status !== 'superseded').map(item => [item.id, item]));
  return latestDeliverablePairs(readCapabilityExecutionPairs(messages), runId)
    .filter(({ execution }) => {
      // An in-place edit keeps the ID but can assign an entirely different task.
      const item = active.get(execution.workItemId);
      return item?.capability === execution.capability && item.objective === execution.task;
    })
    .flatMap(({ result }) => result.deliverables ?? [])
    .filter((reference, index, references) => references.findIndex(other => other.uri === reference.uri) === index);
}

/** A reply owns its selected references, so historical projection needs no current plan. */
export function readReplyDeliverables(reply: BaseMessage | null | undefined): Deliverable[] {
  const declarations = reply?.additional_kwargs?.deliverables;
  return declarations === undefined ? [] : parseDeliverables(declarations);
}

/** Project runtime-owned file references onto the public reply. */
export function withReplyDeliverables(
  reply: AIMessage,
  messages: readonly BaseMessage[],
  state: ReplyState,
): AIMessage {
  const deliverables = selectReplyDeliverables(messages, state);
  const { deliverables: _modelDeclarations, ...additionalKwargs } = reply.additional_kwargs;
  return new AIMessage({ ...reply,
    additional_kwargs: { ...additionalKwargs, ...(deliverables.length ? { deliverables } : {}) },
  });
}
