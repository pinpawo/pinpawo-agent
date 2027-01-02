import type { BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { deliveryIndex, visibleReferences, type DeliveryReference } from '../messages/evidence';
import { MAX_PREVIEW_CHARS, TOTAL_PREVIEW_CHARS, preview } from '../messages/evidence/preview';
import type { WorkItem } from '../workQueue/queue';
import { executionsFromPairs, readCapabilityExecutionPairs } from './executionMessages';
import { isContextCompactionMessage } from './messageViews/retention';

const envelope = z.object({
  summary: z.string().trim().min(1), references: z.array(z.unknown()).default([]),
});
const choice = z.object({
  source: z.string(),
  purpose: z.string().trim().min(1),
  work_item_id: z.string().min(1).nullish(),
}).strict();

type Source = Pick<DeliveryReference, 'message_id' | 'uri'>;

export const referenceInstructions = [
  'Return only JSON {"summary":"...","references":[{"source":"D1","work_item_id":"...","purpose":"..."}]}.',
  'Write a compact summary in plain prose. Group repetitive completed requests without listing unrelated results. Escape quotes and newlines inside JSON strings.',
  'Use the work items to decide which earlier results matter, including results from different, completed items.',
  'In summary preserve the user’s exact continuation conditions, what is already done, and what the final response must include.',
  'When the user will need a fact missing from the summary, keep a source that can recover it. Only selected sources carry forward to the next summary.',
  'Reconsider previous references alongside new ones. Prefer a short list in priority order. Keep each source needed to resume work or deliver the requested results. An empty array is fine.',
  'Choose a provided D label for a delivery or A label for a file. Use a current work_item_id when related, otherwise omit it.',
  'Briefly describe what each source recovers. Labels are temporary. Keep them out of the summary.',
  'Use references for long results. Keep exact short facts when useful. A pending item alone does not prove that work never ran.',
].join('\n');

/** Source labels only exist for this invocation. The model never has to copy
 * an opaque ID or generate a file address. Only retiring main receipts and
 * previously selected links participate, never the entire evidence archive. */
export function compactionReferences(
  messages: readonly BaseMessage[], retiring: readonly BaseMessage[], work: readonly WorkItem[],
) {
  // Filtering out retained messages first could make unrelated rows adjacent.
  const history = readCapabilityExecutionPairs(messages);
  const index = deliveryIndex(executionsFromPairs(history));
  const sources = new Map<string, Source>();
  let deliveries = 0, files = 0;
  function label(source: Source) {
    const key = source.uri ? 'A' + ++files : 'D' + ++deliveries;
    sources.set(key, source);
    return key;
  }

  const previous = retiring.filter(isContextCompactionMessage).flatMap(summary =>
    visibleReferences(summary, index).map(({ message_id, uri, purpose, work_item_id }) => {
      const { execution } = index.get(message_id)!;
      return { source: label({ message_id, ...(uri && { uri }) }), capability: execution.capability, task: execution.task,
        purpose, previous_work_item_id: work_item_id };
    }));
  const replacements = new Map<BaseMessage, string>();
  const retiringSet = new Set(retiring);
  const pairs = history.filter(({ callMessage, resultMessage }) =>
    retiringSet.has(callMessage) && retiringSet.has(resultMessage));
  const limit = Math.min(MAX_PREVIEW_CHARS, Math.floor(TOTAL_PREVIEW_CHARS / Math.max(1, pairs.length)));
  for (const { record, resultMessage } of pairs) {
    if (record.kind !== 'executed' || !record.result.delivery || record.result.status !== 'returned') continue;
    const { delivery, deliverables } = record.result;
    const message_id = resultMessage.id!;
    replacements.set(resultMessage, JSON.stringify({
      source: label({ message_id }), status: record.result.status,
      capability: record.execution.capability, original_work_item_id: record.execution.workItemId,
      task: delivery.task, text: preview(delivery.text, limit),
      artifacts: deliverables?.map(({ uri, title }) => ({
        source: label({ message_id, uri }), title: preview(title || uri, 160),
      })),
    }));
  }

  function parse(text: string) {
    // Plain summaries can still express that nothing needs a source.
    if (!sources.size || !/^(?:```(?:json)?\s*)?\{/i.test(text)) return { summary: text, references: [] };
    const raw = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return;
    }
    const response = envelope.safeParse(value).data;
    if (!response) return;
    const references: DeliveryReference[] = [];
    const seen = new Set<string>();
    for (const value of response.references) {
      const selected = choice.safeParse(value).data;
      if (!selected || seen.has(selected.source)) continue;
      const source = sources.get(selected.source);
      if (!source) continue;
      const { work_item_id, purpose } = selected;
      if (work_item_id && !work.some(item => item.id === work_item_id)) continue;
      references.push({ ...source, purpose, ...(work_item_id && { work_item_id }) });
      seen.add(selected.source);
    }
    return { summary: response.summary, references };
  }

  return { previous, replacements, parse, hasSources: sources.size > 0 };
}
