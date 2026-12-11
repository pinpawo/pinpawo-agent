import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { parseDeliverables, type Deliverable } from '@pinpawo/agent-contracts';
import { readCapabilityExecutions } from './executionMessages';
import type { RunSupervisorState } from './runSupervisor/state';

/** Select current-run attachments, optionally including independent deliveries. */
export function replyDeliverableExecutions(
  messages: readonly BaseMessage[],
  plan: RunSupervisorState,
  runId: string,
  { includeIndependent = false }: { includeIndependent?: boolean } = {},
) {
  if (!includeIndependent && plan.runId !== runId) return [];
  const completed = new Set(plan.runId === runId
    ? plan.plan.filter(item => item.status === 'completed').map(item => item.id) : []);
  const executions = readCapabilityExecutions(messages).filter(({ metadata, execution }) =>
    metadata.runId === runId
    && (execution.independent ? includeIndependent : completed.has(execution.workItemId)));
  const latest = new Map(executions.map(record => [record.execution.workItemId, record]));
  return executions.filter(record => latest.get(record.execution.workItemId) === record
    && record.result.status === 'returned' && record.result.deliverables?.length);
}

export function selectReplyDeliverables(
  messages: readonly BaseMessage[],
  plan: RunSupervisorState,
  runId: string,
  { includeIndependent = false }: { includeIndependent?: boolean } = {},
): Deliverable[] {
  return replyDeliverableExecutions(messages, plan, runId, { includeIndependent })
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
  plan: RunSupervisorState,
  runId: string,
  { includeIndependent = false }: { includeIndependent?: boolean } = {},
): AIMessage {
  const deliverables = selectReplyDeliverables(messages, plan, runId, { includeIndependent });
  const { deliverables: _modelDeclarations, ...additionalKwargs } = reply.additional_kwargs;
  return new AIMessage({ ...reply,
    additional_kwargs: { ...additionalKwargs, ...(deliverables.length ? { deliverables } : {}) },
  });
}
