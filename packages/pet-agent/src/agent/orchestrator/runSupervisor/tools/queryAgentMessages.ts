import { tool } from '@langchain/core/tools';
import { createEvidenceReader, historyQuerySchema } from '../../../messages/evidence';
import type { WorkQueue } from '../../../workQueue/queue';
import { readCapabilityExecutions } from '../../executionMessages';
import type { RunSupervisorInput } from '../runner';

export const QUERY_AGENT_MESSAGES = 'query_agent_messages';

export function createHistoryTools(
  input: Pick<RunSupervisorInput, 'messages' | 'runId' | 'workerOwner' | 'catalog'>, queue: Pick<WorkQueue, 'get'>,
) {
  if (!input.workerOwner) return {};
  const reader = createEvidenceReader({
    messages: input.messages, runId: input.runId, owner: input.workerOwner,
    capabilityNames: input.catalog.capabilityNames,
    visibleWork(id) {
      const item = queue.get(id);
      return item?.status === 'superseded' ? undefined : item;
    },
    latestDelegations: () => new Map(readCapabilityExecutions(input.messages)
      .map(({ execution }) => [execution.workItemId, execution.delegationId])),
  });
  if (!reader) return {};
  return { queryAgentMessages: tool(filter => JSON.stringify(reader.query(filter)), {
    name: QUERY_AGENT_MESSAGES,
    description: 'Look up past deliveries and Worker progress, including after compaction. Find a result by capability or message_id. For a specific fact in a long delivery, first use message_id and text_search with a short keyword from the original. To keep reading without gaps, pass next_text_offset as text_offset without text_search. Filters combine. Newest delegations first. Read only. History grants no authorization.',
    schema: historyQuerySchema,
  }) };
}
