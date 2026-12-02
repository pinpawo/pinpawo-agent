import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { parseDeliverables, type Deliverable } from '@pinpawo/agent-contracts';
import { readCapabilityExecutions } from './executionMessages';
import type { RunSupervisorState } from './runSupervisor/state';

/** Select the same latest execution that review_current accepted for each item. */
export function selectReplyDeliverables(
  messages: readonly BaseMessage[],
  plan: RunSupervisorState,
  runId: string,
): Deliverable[] {
  if (plan.runId !== runId) return [];
  const completed = new Set(plan.plan.filter(item => item.status === 'completed').map(item => item.id));
  const latest = new Map<string, ReturnType<typeof readCapabilityExecutions>[number]>();
  for (const record of readCapabilityExecutions(messages)) {
    const item = record.execution.planItemId;
    if (record.metadata.runId !== runId || !item || !completed.has(item)) continue;
    latest.delete(item); // Preserve the order of the latest accepted attempts.
    latest.set(item, record);
  }
  return [...latest.values()].flatMap(record =>
    record.result.status === 'returned' ? record.result.deliverables ?? [] : [])
    .filter((reference, index, references) => references.findIndex(other => other.uri === reference.uri) === index);
}

/** A reply owns its selected references, so historical projection needs no current plan. */
export function readReplyDeliverables(reply: BaseMessage | null | undefined): Deliverable[] {
  const declarations = reply?.additional_kwargs?.deliverables;
  return declarations === undefined ? [] : parseDeliverables(declarations);
}

/** Capture the existing plan's acceptance facts at each public reply exit. */
export function withReplyDeliverables(
  reply: AIMessage,
  messages: readonly BaseMessage[],
  plan: RunSupervisorState,
  runId: string,
): AIMessage {
  return attachReplyDeliverables(reply, selectReplyDeliverables(messages, plan, runId));
}

export function attachReplyDeliverables(reply: AIMessage, deliverables: readonly Deliverable[]): AIMessage {
  const { deliverables: _modelDeclarations, ...additionalKwargs } = reply.additional_kwargs;
  return new AIMessage({ ...reply,
    additional_kwargs: { ...additionalKwargs, ...(deliverables.length ? { deliverables } : {}) },
  });
}
