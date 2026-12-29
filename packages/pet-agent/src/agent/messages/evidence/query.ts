import type { BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { getAgentMessageMetadata } from '../metadata';
import { queryAgentMessages } from '../query';
import { preview } from './preview';
import { readEvidenceRecord, type EvidenceRecord, type MainExecution } from './records';
import { deliveryIndex } from './references';

const FULL_DELIVERY_LIMIT = 16_384;
const TEXT_PAGE_SIZE = 4096;
const SEARCH_CONTEXT = 256;

// Independent schemas keep provider tool definitions free of cross-field references.
const id = () => z.string().trim().min(1).optional();
export const historyQuerySchema = z.object({
  kind: z.enum(['delivery', 'progress']).optional()
    .describe('delivery: returned work, including retired items. progress: notes with their same-batch tool results on matching work.'),
  capability: id().describe('Find prior results by Capability name without knowing an ID.'),
  message_id: id().describe('Read one record by the message_id from a returned delivery, summary reference or previous lookup.'),
  work_item_id: id(),
  delegation_id: id(),
  run_id: id(),
  detail: z.enum(['compact', 'full']).optional().describe('Compact by default. Full returns original text, paging very long deliveries.'),
  text_offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
    .describe('Read a delivery by message_id from this zero-based Unicode character offset. Continue with next_text_offset.'),
  text_search: z.string().min(1).max(256).refine(text => !!text.trim()).optional()
    .describe('With message_id, find the first exact, case-sensitive substring at or after text_offset. Literal text only.'),
  offset: z.number().int().nonnegative().optional().describe('Use next_offset with the same filters for the next page.'),
  limit: z.number().int().min(1).max(32).optional().describe('Maximum records to return, default 8.'),
}).strict().refine(query => (query.text_offset === undefined && query.text_search === undefined)
  || (query.message_id && query.kind !== 'progress'),
  { path: ['message_id'], message: 'text_offset and text_search require the message_id of a delivery.' });

export type HistoryQuery = z.infer<typeof historyQuerySchema>;

type EvidenceScope = {
  messages: readonly BaseMessage[];
  runId: string;
  threadId?: string | null;
  executions: readonly MainExecution[];
  capabilityNames: readonly string[];
  /** Read on every lookup, including after edits within this invocation. */
  visibleWork(workItemId: string): { capability: string; objective: string } | undefined;
};

// JS indexes strings in UTF-16. Walk only code point boundaries for a literal match.
function searchStart(text: string, term: string, from: number) {
  let position = 0, index = 0;
  for (const char of text) {
    if (position >= from && text.startsWith(term, index)) return Math.max(from, position - SEARCH_CONTEXT);
    index += char.length;
    position++;
  }
  return -1;
}

function project(record: EvidenceRecord, filter: HistoryQuery) {
  if (record.kind === 'progress') {
    return filter.detail === 'full' ? record
      : { ...record, results: record.results.map(r => ({ ...r, content: preview(r.content) })) };
  }
  const { delivery } = record;
  const start = filter.text_search === undefined ? filter.text_offset
    : searchStart(delivery.text, filter.text_search, filter.text_offset ?? 0);
  if (start === -1) return;
  if (start === undefined && filter.detail !== 'full') {
    return { ...record, delivery: { ...delivery, text: preview(delivery.text) } };
  }
  if (start === undefined && delivery.text.length <= FULL_DELIVERY_LIMIT) return record;

  // Count code points without allocating an array for the entire delivery.
  // A cursor can never split a surrogate pair, even across repeated reads.
  const offset = start ?? 0;
  const page: string[] = [];
  let length = 0;
  for (const char of delivery.text) {
    if (length >= offset && page.length < TEXT_PAGE_SIZE) page.push(char);
    length++;
  }
  if (start === undefined && length <= FULL_DELIVERY_LIMIT) return record;
  const next = offset + page.length;
  return {
    ...record, delivery: { ...delivery, text: page.join('') },
    text_offset: offset, text_length: length, ...(next < length && { next_text_offset: next }),
  };
}

/** Join private notes to their original main receipt. Keep the receipt readable
 * when the work is retired, edited or no longer in the capability catalog. */
export function createEvidenceReader(scope: EvidenceScope) {
  const { messages, runId, threadId, executions, capabilityNames } = scope;
  const deliveries = [...deliveryIndex(executions).values()].reverse();
  if (!deliveries.length) return;
  const latest = new Map(executions.map(({ execution }) => [execution.workItemId, execution.delegationId]));
  const grouped = new Map(deliveries.map(source =>
    [source.execution.delegationId, { source, notes: [] as BaseMessage[] }]));
  const progress = queryAgentMessages(messages).evidence(message => {
    const meta = getAgentMessageMetadata(message);
    return threadId !== undefined && meta.threadId === threadId
      && typeof meta.capability === 'string' && capabilityNames.includes(meta.capability);
  }).select().messages;
  for (const note of progress) {
    const meta = getAgentMessageMetadata(note);
    const group = typeof meta.delegationId === 'string' && grouped.get(meta.delegationId);
    if (!group) continue;
    const { execution, delivery } = group.source;
    if (meta.workItemId === execution.workItemId && meta.runId === delivery.scope.runId
      && meta.capability === execution.capability && meta.task === execution.task) group.notes.push(note);
  }

  type Entry = { source: typeof deliveries[number]; note?: BaseMessage };
  return {
    query(filter: HistoryQuery) {
      // Newest delegation first. Recheck the live plan on every read and
      // preserve batch order without decoding notes outside the requested page.
      const selected: Entry[] = [];
      const includeNotes = filter.kind !== 'delivery' && filter.text_offset === undefined && filter.text_search === undefined;
      for (const { source, notes } of grouped.values()) {
        const { workItemId, capability, task, delegationId } = source.execution;
        const { delivery } = source;
        if ((filter.capability && filter.capability !== capability)
          || (filter.run_id && filter.run_id !== delivery.scope.runId)
          || (filter.work_item_id && filter.work_item_id !== workItemId)
          || (filter.delegation_id && filter.delegation_id !== delegationId)) continue;

        const item = includeNotes && notes.length ? scope.visibleWork(workItemId) : undefined;
        if (item?.capability === capability && item.objective === task) {
          for (const note of notes) {
            if (!filter.message_id || note.id === filter.message_id) selected.push({ source, note });
          }
        }
        if (filter.kind !== 'progress' && (!filter.message_id || filter.message_id === source.messageId)) {
          selected.push({ source });
        }
      }
      const { offset = 0, limit = 8 } = filter;
      const read = ({ source, note }: Entry) => {
        const { execution, delivery, deliverables } = source;
        const body = project(note ? readEvidenceRecord(note) : {
          kind: 'delivery', status: 'returned', scope: delivery.scope, delivery,
          ...(deliverables?.length && { deliverables }),
        }, filter);
        if (!body) return [];
        const { workItemId, capability, task, delegationId } = execution;
        const current = runId === delivery.scope.runId && latest.get(workItemId) === delegationId;
        return [{
          ...body,
          message_id: note ? note.id! : source.messageId, work_item_id: workItemId, capability, task,
          period: current ? 'current' : 'previous',
        }];
      };
      // A text search targets at most one delivery. Count it only on a match.
      const hits = filter.text_search === undefined ? undefined : selected.flatMap(read);
      const total = hits?.length ?? selected.length;
      // Several individually small deliveries can still overflow a single model
      // request. Stop between records so next_offset never skips an unread one.
      const records: ReturnType<typeof read> = [];
      let remaining = FULL_DELIVERY_LIMIT;
      for (let i = offset; i < Math.min(total, offset + limit); i++) {
        const record = hits ? hits[i] : read(selected[i])[0];
        if (record.kind === 'delivery') {
          const size = Array.from(record.delivery.text).length;
          if (size > remaining) break;
          remaining -= size;
        }
        records.push(record);
      }
      return {
        records, total,
        ...(offset + records.length < total && { next_offset: offset + records.length }),
        ...(!records.length && { note: 'No visible matches on this page. This does not prove an operation never ran.' }),
      };
    },
  };
}
