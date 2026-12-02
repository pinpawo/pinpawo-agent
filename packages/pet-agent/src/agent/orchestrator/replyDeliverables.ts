import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { parseDeliverables, type Deliverable } from '@pinpawo/agent-contracts';
import { readCapabilityExecutions } from './executionMessages';
import { getAgentMessageRunId } from '../messages';
import type { DelegationDelivery } from './delegation/delivery';
import type { RunSupervisorState } from './runSupervisor/state';

type ReplyResultReference = { id: string; title: string; text: string };
type ExecutionRecords = ReturnType<typeof readCapabilityExecutions>;

/** Select the same latest execution that review_current accepted for each item. */
function acceptedDeliverables(currentRun: ExecutionRecords, plan: RunSupervisorState): Deliverable[] {
  const completed = new Set(plan.plan.filter(item => item.status === 'completed').map(item => item.id));
  const executions = currentRun.filter(record => completed.has(record.execution.planItemId));
  const latest = new Map(executions.map(record => [record.execution.planItemId, record]));
  return executions.flatMap(record => latest.get(record.execution.planItemId) === record
    && record.result.status === 'returned' ? record.result.deliverables ?? [] : [])
    .filter((reference, index, references) => references.findIndex(other => other.uri === reference.uri) === index);
}

/** A reply owns its selected references, so historical projection needs no current plan. */
export function readReplyDeliverables(reply: BaseMessage | null | undefined): Deliverable[] {
  const declarations = reply?.additional_kwargs?.deliverables;
  return declarations === undefined ? [] : parseDeliverables(declarations);
}

/** Read only the evidence carried by this reply, not earlier tool messages. */
export function readReplyResultReferences(reply: BaseMessage | null | undefined): ReplyResultReference[] {
  const references: unknown = reply?.additional_kwargs?.resultReferences;
  if (!Array.isArray(references)) return [];
  return references.filter((item): item is ReplyResultReference =>
    !!item && typeof item.id === 'string' && !!item.id
    && typeof item.title === 'string' && typeof item.text === 'string' && !!item.text.trim())
    .map(({ id, title, text }) => ({ id, title, text }));
}

/** Only runtime-produced deliveries may become structured reply metadata. */
export function withReplyOutput(
  reply: AIMessage,
  deliverables: readonly Deliverable[],
  deliveries: readonly DelegationDelivery[],
): AIMessage {
  const resultReferences = deliveries.map(delivery => ({
    id: delivery.id, title: delivery.task, text: delivery.text,
  }));
  const { deliverables: _modelDeliverables, resultReferences: _modelReferences, ...additionalKwargs } = reply.additional_kwargs;
  return new AIMessage({ ...reply, additional_kwargs: {
    ...additionalKwargs,
    ...(deliverables.length ? { deliverables } : {}),
    ...(resultReferences.length ? { resultReferences } : {}),
  } });
}

function plannedExecutionRecords(messages: readonly BaseMessage[], runId: string): ExecutionRecords {
  return readCapabilityExecutions(messages.filter(message => getAgentMessageRunId(message) === runId));
}

function returnedDeliveries(records: ExecutionRecords): DelegationDelivery[] {
  return records.flatMap(({ result }) => result.status === 'returned' && result.delivery ? [result.delivery] : []);
}

/** Preserve earlier deliveries when an approval stops a planned run, without attaching files. */
export function withPlannedReviewStopOutput(reply: AIMessage, messages: readonly BaseMessage[], runId: string): AIMessage {
  return withReplyOutput(reply, [], returnedDeliveries(plannedExecutionRecords(messages, runId)));
}

/** Generate reply metadata from this run's execution evidence before handing off to Host. */
export function withPlannedReplyOutput(
  reply: AIMessage,
  messages: readonly BaseMessage[],
  plan: RunSupervisorState,
  runId: string,
): AIMessage {
  const currentRun = plannedExecutionRecords(messages, runId);
  return withReplyOutput(reply, plan.runId === runId ? acceptedDeliverables(currentRun, plan) : [],
    returnedDeliveries(currentRun));
}
