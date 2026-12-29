import type { BaseMessage } from '@langchain/core/messages';
import { z } from 'zod';
import { getAgentMessageMetadata } from '../metadata';
import { queryAgentMessages } from '../query';
import { preview } from './preview';
import { readEvidenceRecord, type EvidenceRecord } from './records';

const FULL_DELIVERY_LIMIT = 16_384;
const TEXT_PAGE_SIZE = 4096;
const SEARCH_CONTEXT = 256;

// Independent schemas keep provider tool definitions free of cross-field references.
const id = () => z.string().trim().min(1).optional();
export const historyQuerySchema = z.object({
  kind: z.enum(['delivery', 'progress']).optional()
    .describe('delivery: returned work, including retired items. progress: notes with their same-batch tool results on matching work.'),
  capability: id().describe('Find prior results by Capability name without knowing an ID.'),
  message_id: id().describe('Read one record by the message_id returned by a previous lookup.'),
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
  owner: string;
  capabilityNames: readonly string[];
  /** Read on every lookup, including after edits within this invocation. */
  visibleWork(workItemId: string): { capability: string; objective: string } | undefined;
  /** Last actual delegation ID per work item in this Root snapshot. */
  latestDelegations(): ReadonlyMap<string, string>;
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

// Only previously shared deliveries can outlive an item. Private tool inputs and
// results stay scoped to the exact work, even after an edit in the same turn.
function visible(message: BaseMessage, scope: EvidenceScope) {
  const meta = getAgentMessageMetadata(message);
  if (typeof meta.workItemId !== 'string') return false;
  if (meta.evidenceKind === 'delivery') return true;
  const item = scope.visibleWork(meta.workItemId);
  return meta.evidenceKind === 'progress' && !!item
    && item.capability === meta.capability && item.objective === meta.task;
}

function matches(message: BaseMessage, query: HistoryQuery) {
  const meta = getAgentMessageMetadata(message);
  if ((query.text_offset !== undefined || query.text_search !== undefined)
    && (!query.message_id || meta.evidenceKind !== 'delivery')) return false;
  return (!query.kind || meta.evidenceKind === query.kind)
    && (!query.message_id || message.id === query.message_id)
    && (!query.capability || meta.capability === query.capability)
    && (!query.run_id || meta.runId === query.run_id)
    && (!query.work_item_id || meta.workItemId === query.work_item_id)
    && (!query.delegation_id || meta.delegationId === query.delegation_id);
}

/** Apply invocation permissions. Progress also requires a match against the live queue. */
export function visibleEvidence(messages: readonly BaseMessage[], owner: string, capabilityNames: readonly string[]) {
  return queryAgentMessages(messages).evidence(message => {
    const meta = getAgentMessageMetadata(message);
    return !!owner && meta.owner === owner && typeof meta.capability === 'string'
      && capabilityNames.includes(meta.capability);
  }).select().messages;
}

/** A read-only view over Root records. No checkpoint reads or model calls. */
export function createEvidenceReader(scope: EvidenceScope) {
  const { messages, runId, owner, capabilityNames } = scope;
  const published = visibleEvidence(messages, owner, capabilityNames);
  if (!published.some(m => visible(m, scope))) return;

  const latest = scope.latestDelegations();
  return {
    query(filter: HistoryQuery) {
      // Newest delegations first, original note order within a delegation.
      // Recheck the live queue on each read and decode only the requested page.
      const groups = new Map<string, BaseMessage[]>();
      for (const message of published) {
        if (!matches(message, filter) || !visible(message, scope)) continue;
        const { delegationId } = getAgentMessageMetadata(message);
        if (typeof delegationId !== 'string') continue;
        const group = groups.get(delegationId);
        if (group) group.push(message);
        else groups.set(delegationId, [message]);
      }
      const selected = [...groups.values()].reverse().flat();
      const { offset = 0, limit = 8 } = filter;
      const read = (message: BaseMessage) => {
        const meta = getAgentMessageMetadata(message);
        const body = project(readEvidenceRecord(message), filter);
        if (!body) return [];
        const current = runId === meta.runId && latest.get(String(meta.workItemId)) === meta.delegationId;
        return [{
          ...body,
          message_id: message.id, work_item_id: meta.workItemId, capability: meta.capability, task: meta.task,
          period: current ? 'current' : 'previous',
        }];
      };
      // A text search targets at most one authorized message. Count it only on a match.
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
