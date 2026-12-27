import type { BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { getAgentMessageMetadata } from '../metadata';
import { visibleEvidence } from './query';
import { readEvidenceRecord } from './records';

// A cross-item link describes why a source may still be useful. The source
// delivery retains its own identity even after its original work item retires.
const referenceSchema = z.object({
  message_id: z.string().min(1),
  work_item_id: z.string().min(1).optional(),
  purpose: z.string().trim().min(1),
  uri: z.string().min(1).optional(),
}).strict();
export type DeliveryReference = z.infer<typeof referenceSchema>;

export function deliveryIndex(messages: readonly BaseMessage[], owner: string, capabilityNames: readonly string[]) {
  const deliveries = new Map<string, BaseMessage>();
  for (const message of visibleEvidence(messages, owner, capabilityNames)) {
    if (message.id && getAgentMessageMetadata(message).evidenceKind === 'delivery') {
      deliveries.set(message.id, message);
    }
  }
  return deliveries;
}

/** Reapply the current read boundary both when rolling forward and when rendering. */
export function visibleReferences(summary: BaseMessage, index: ReadonlyMap<string, BaseMessage>) {
  const references = getAgentMessageMetadata(summary).deliveryReferences;
  if (!Array.isArray(references)) return [];
  return references.flatMap(value => {
    const ref = referenceSchema.safeParse(value).data;
    if (!ref) return [];
    const message = index.get(ref.message_id);
    if (!message) return [];
    if (ref.uri) {
      const record = readEvidenceRecord(message);
      if (record.kind !== 'delivery' || !record.deliverables?.some(file => file.uri === ref.uri)) return [];
    }
    return [ref];
  });
}
