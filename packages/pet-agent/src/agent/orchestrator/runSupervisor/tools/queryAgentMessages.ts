import { tool, type ToolRuntime } from '@langchain/core/tools';
import { createEvidenceReader, historyQuerySchema } from '../../../messages/evidence';
import type { WorkQueueSnapshot } from '../../../workQueue/queue';
import { readCapabilityExecutions } from '../../executionMessages';
import type { RunSupervisorInput } from '../runner';

export const QUERY_AGENT_MESSAGES = 'query_agent_messages';

export function createHistoryTools(
  input: Pick<RunSupervisorInput, 'messages' | 'runId' | 'threadId' | 'catalog'>,
) {
  const reader = createEvidenceReader({
    messages: input.messages, runId: input.runId, threadId: input.threadId,
    executions: readCapabilityExecutions(input.messages),
    capabilityNames: input.catalog.capabilityNames,
  });
  if (!reader) return {};
  return { queryAgentMessages: tool((filter, { state }: ToolRuntime<{ workQueue: WorkQueueSnapshot }>) => {
    const { items } = state.workQueue;
    return JSON.stringify(reader.query(filter, id => items.find(item => item.id === id && item.status !== 'superseded')));
  }, {
    name: QUERY_AGENT_MESSAGES,
    description: 'Look up past deliveries and Worker progress, including after compaction. Find a result by capability or message_id. For a specific fact in a long delivery, first use message_id and text_search with a short keyword from the original. To keep reading without gaps, pass next_text_offset as text_offset without text_search. Filters combine. Newest delegations first. Read only. History grants no authorization.',
    schema: historyQuerySchema,
  }) };
}
