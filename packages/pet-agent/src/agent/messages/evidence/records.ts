import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { Deliverable } from '@pinpawo/agent-contracts';
import {
  EVIDENCE_LANE, delegationMessageScopesEqual, getAgentMessageMetadata,
  setAgentMessageMetadata, type DelegationMessageScope,
} from '../metadata';
import type { DelegationDelivery } from './delivery';
import type { WorkerEvidence } from './workerProgress';

export type ProgressRecord = WorkerEvidence['notes'][number] & {
  kind: 'progress';
  scope: DelegationMessageScope;
};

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
  deliverables: Deliverable[];
  evidence?: WorkerEvidence;
};

/** Validate the envelope against the metadata used for selection before returning its contents. */
export function readEvidenceRecord(message: BaseMessage): EvidenceRecord {
  const meta = getAgentMessageMetadata(message);
  const body = JSON.parse(message.text) as EvidenceRecord;
  if (!HumanMessage.isInstance(message) || !message.id || meta.synthetic !== true || meta.lane !== EVIDENCE_LANE
    || [meta.owner, meta.workItemId, meta.capability, meta.task, meta.runId, meta.delegationId]
      .some(value => typeof value !== 'string' || !value.trim())
    || body.kind !== meta.evidenceKind || body.scope.delegationId !== meta.delegationId
    || body.scope.runId !== meta.runId || body.scope.lane !== `capability:${meta.capability}`) {
    throw new Error('Mismatched message history metadata.');
  }
  if (body.kind === 'delivery' && body.status === 'returned' && body.delivery.id === message.id
    && body.delivery.task === meta.task && delegationMessageScopesEqual(body.delivery.scope, body.scope)
    && typeof body.delivery.text === 'string' && body.delivery.text.trim()) return body;
  if (body.kind === 'progress' && message.id.startsWith(`evidence:${body.scope.delegationId}:progress:`)
    && body.message.type === 'ai' && body.message.tool_calls.length
    && body.message.tool_calls.length === body.results.length) return body;
  throw new Error('Mismatched message history record.');
}

/** Persist alongside the native receipt. Never replay these as live tool results. */
export function evidenceMessages(input: EvidenceSource, owner: string, result: Publication) {
  const { delivery, evidence, deliverables } = result;
  if (result.status !== 'returned' || !delivery || !evidence) return [];
  const { scope } = delivery;
  if (scope.delegationId !== input.delegationId || scope.lane !== `capability:${input.capability}`
    || delivery.task !== input.task) throw new Error('Delivery does not belong to this delegation.');
  function record(id: string, body: EvidenceRecord) {
    return setAgentMessageMetadata(new HumanMessage({ id, content: JSON.stringify(body) }), {
      lane: EVIDENCE_LANE, synthetic: true, evidenceKind: body.kind, owner, workItemId: input.workItemId,
      capability: input.capability, task: input.task, runId: scope.runId, delegationId: scope.delegationId,
    });
  }

  // Call IDs may repeat between batches. The position is within this delegation only.
  const messages = evidence.notes.map((note, index) => record(
    `evidence:${scope.delegationId}:progress:${index}`, { kind: 'progress', scope, ...note },
  ));
  if (evidence.publishDelivery) {
    messages.push(record(delivery.id, {
      kind: 'delivery', scope, status: 'returned', delivery,
      ...(deliverables.length ? { deliverables } : {}),
    }));
  }
  return messages;
}
