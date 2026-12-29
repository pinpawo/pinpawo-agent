import type { BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { getAgentMessageMetadata } from '../metadata';
import type { MainExecution } from './records';

// A cross-item link describes why a source may still be useful. The source
// delivery retains its own identity even after its original work item retires.
const referenceSchema = z.object({
  message_id: z.string().min(1),
  work_item_id: z.string().min(1).optional(),
  purpose: z.string().trim().min(1),
  uri: z.string().min(1).optional(),
}).strict();
export type DeliveryReference = z.infer<typeof referenceSchema>;

/** Resolve only validated main receipts. IDs are stable across summary rewrites. */
export function deliveryIndex(executions: readonly MainExecution[]) {
  return new Map(executions.flatMap(({ messageId, execution, result }) => {
    const { delivery, deliverables } = result;
    return delivery ? [[messageId, { messageId, execution, delivery, deliverables }] as const] : [];
  }));
}

export function visibleReferences(summary: BaseMessage, index: ReturnType<typeof deliveryIndex>) {
  const references = getAgentMessageMetadata(summary).deliveryReferences;
  if (!Array.isArray(references)) return [];
  return references.flatMap(value => {
    const ref = referenceSchema.safeParse(value).data;
    if (!ref) return [];
    const source = index.get(ref.message_id);
    if (!source || (ref.uri && !source.deliverables?.some(file => file.uri === ref.uri))) return [];
    return [ref];
  });
}
