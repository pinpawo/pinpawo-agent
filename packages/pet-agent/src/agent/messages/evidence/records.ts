import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { Deliverable } from '@pinpawo/agent-contracts';
import {
  EVIDENCE_LANE, getAgentMessageMetadata, setAgentMessageMetadata, type DelegationMessageScope,
} from '../metadata';
import type { DelegationDelivery } from './delivery';
import type { WorkerEvidence } from './workerProgress';

export type ProgressRecord = WorkerEvidence[number] & {
  kind: 'progress';
  scope: DelegationMessageScope;
};

/** The query result for a main receipt. Only progress is persisted in evidence. */
export type DeliveryRecord = {
  kind: 'delivery';
  scope: DelegationMessageScope;
  status: 'returned';
  delivery: DelegationDelivery;
  deliverables?: Deliverable[];
};

export type EvidenceRecord = ProgressRecord | DeliveryRecord;

type EvidenceSource = {
  readonly workItemId: string;
  readonly delegationId: string;
  readonly capability: string;
  readonly task: string;
};

type Publication = {
  status: 'returned' | 'missing_deliverable';
  delivery: DelegationDelivery | null;
  deliverables?: Deliverable[];
  evidence?: WorkerEvidence;
};

/** The orchestrator supplies validated native pairs, including attempts with no delivery. */
export type MainExecution = { messageId: string; execution: EvidenceSource; result: Publication };

export function readEvidenceRecord(message: BaseMessage): ProgressRecord {
  const meta = getAgentMessageMetadata(message);
  const body = JSON.parse(message.text) as ProgressRecord;
  if (!HumanMessage.isInstance(message) || !message.id || meta.synthetic !== true || meta.lane !== EVIDENCE_LANE
    || [meta.workItemId, meta.capability, meta.task, meta.runId, meta.delegationId]
      .some(value => typeof value !== 'string' || !value.trim())
    || body.kind !== 'progress' || body.scope.delegationId !== meta.delegationId
    || body.scope.runId !== meta.runId || body.scope.lane !== `capability:${meta.capability}`
    || !message.id.startsWith(`evidence:${body.scope.delegationId}:progress:`)
    || body.message.type !== 'ai' || !body.message.tool_calls.length
    || body.message.tool_calls.length !== body.results.length) {
    throw new Error('Mismatched Worker progress record.');
  }
  return body;
}

/** Persist just the notes and matching batches alongside a returned delegation. */
export function evidenceMessages(input: EvidenceSource, threadId: string | null, result: Publication) {
  const { delivery, evidence } = result;
  if (result.status !== 'returned' || !delivery || !evidence?.length) return [];
  const { scope } = delivery;
  if (scope.delegationId !== input.delegationId || scope.lane !== `capability:${input.capability}`
    || delivery.task !== input.task) throw new Error('Delivery does not belong to this delegation.');

  // Call IDs may repeat between batches. The position is within this delegation only.
  return evidence.map((note, index) => {
    const id = `evidence:${scope.delegationId}:progress:${index}`;
    const body: ProgressRecord = { kind: 'progress', scope, ...note };
    return setAgentMessageMetadata(new HumanMessage({ id, content: JSON.stringify(body) }), {
      lane: EVIDENCE_LANE, synthetic: true, threadId, workItemId: input.workItemId,
      capability: input.capability, task: input.task, runId: scope.runId, delegationId: scope.delegationId,
    });
  });
}
