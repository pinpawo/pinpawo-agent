import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import type { Deliverable } from '@pinpawo/agent-contracts';
import type { MessageToolCallInfo } from '../../../utils/messages';
import {
  EVIDENCE_LANE, delegationMessageScopesEqual, getAgentMessageDelegationScope, getAgentMessageMetadata, setAgentMessageMetadata,
  type AgentMessageMetadata, type DelegationMessageScope,
} from '../metadata';
import { queryAgentMessages } from '../query';
import type { DelegationDelivery } from './delivery';
import { noteBatches, type WorkerEvidence } from './workerProgress';

export type ProgressRecord = {
  kind: 'progress';
  scope: DelegationMessageScope;
  message: { type: 'ai'; content: string; tool_calls: MessageToolCallInfo[] };
  results: { type: 'tool'; name?: string; tool_call_id: string; content: string; status?: 'success' | 'error' }[];
};

/** The query result for a main receipt. Its text is also the Worker's final AI turn. */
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
  status: 'returned' | 'stopped';
  delivery: DelegationDelivery | null;
  deliverables?: Deliverable[];
  evidence?: WorkerEvidence;
};

/** The orchestrator supplies validated native pairs, including attempts with no delivery. */
export type MainExecution = {
  messageId: string;
  metadata: AgentMessageMetadata;
  execution: EvidenceSource;
  result: Publication;
};

export type PublishedNote = ProgressRecord & {
  message_id: string;
  work_item_id: string;
  capability: string;
  task: string;
};

/** Reconstruct query records from native pairs. A standalone final AI message
 * never becomes a second progress record for the same text. */
export function readPublishedNotes(messages: readonly BaseMessage[], accept: (row: BaseMessage) => boolean = () => true) {
  const rows = queryAgentMessages(messages).evidence(accept).select().messages;
  return noteBatches(rows).flatMap(({ row, calls, results }): PublishedNote[] => {
    const meta = getAgentMessageMetadata(row);
    const { workItemId, capability, task, runId, delegationId } = meta;
    if (!row.id || typeof workItemId !== 'string' || typeof capability !== 'string' || typeof task !== 'string'
      || typeof runId !== 'string' || typeof delegationId !== 'string') return [];
    if (results.some(result => {
      const other = getAgentMessageMetadata(result);
      return ['threadId', 'workItemId', 'capability', 'task', 'runId', 'delegationId'].some(key => other[key] !== meta[key]);
    })) return [];
    return [{
      kind: 'progress', scope: { lane: `capability:${capability}`, runId, delegationId },
      message_id: row.id, work_item_id: workItemId, capability, task,
      message: { type: 'ai', content: row.text, tool_calls: calls },
      results: results.map(result => ({
        type: 'tool', name: result.name, tool_call_id: result.tool_call_id, content: result.text, status: result.status,
      })),
    }];
  });
}

/** Publish complete batches independently of whether the Worker wrote a final report. */
export function evidenceMessages(input: EvidenceSource, threadId: string | null, result: Publication) {
  const { evidence, delivery } = result;
  if (!evidence?.length) return [];
  const scope = getAgentMessageDelegationScope(evidence[0]);
  if (!scope || scope.delegationId !== input.delegationId || scope.lane !== `capability:${input.capability}`
    || (delivery && (delivery.task !== input.task || !delegationMessageScopesEqual(scope, delivery.scope)))) {
    throw new Error('Worker evidence does not belong to this delegation.');
  }
  return evidence.map(row => {
    const other = getAgentMessageDelegationScope(row);
    if (!row.id?.trim() || !other || !delegationMessageScopesEqual(scope, other)) {
      throw new Error('Missing message identity or mismatched Worker evidence scope.');
    }
    const copy = AIMessage.isInstance(row) ? new AIMessage({ ...row }) : new ToolMessage({ ...row });
    return setAgentMessageMetadata(copy, {
      lane: EVIDENCE_LANE, threadId, workItemId: input.workItemId,
      capability: input.capability, task: input.task, runId: scope.runId, delegationId: scope.delegationId,
    });
  });
}
