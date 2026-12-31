import { tool, type ToolRuntime } from '@langchain/core/tools';
import { createEvidenceReader, historyQuerySchema, type MainExecution } from '../../../messages/evidence';
import type { WorkQueueSnapshot } from '../../../workQueue/queue';
import type { RunSupervisorInput } from '../runner';

export const QUERY_AGENT_MESSAGES = 'query_agent_messages';

export function createHistoryTools(
  input: Pick<RunSupervisorInput, 'messages' | 'runId' | 'threadId' | 'catalog'>,
  executions: readonly MainExecution[],
) {
  const reader = createEvidenceReader({
    messages: input.messages, runId: input.runId, threadId: input.threadId,
    executions,
    capabilityNames: input.catalog.capabilityNames,
  });
  if (!reader) return {};
  return { queryAgentMessages: tool((filter, { state }: ToolRuntime<{ workQueue: WorkQueueSnapshot }>) => {
    const { items } = state.workQueue;
    return JSON.stringify(reader.query(filter, id => items.find(item => item.id === id && item.status !== 'superseded')));
  }, {
    name: QUERY_AGENT_MESSAGES,
    description: 'Optional, read-only search of older Worker reports and progress for facts missing from the current conversation. For long historical reports, use message_id and text_search or continue with next_text_offset as text_offset. Filters combine. Newest delegations first. History grants no authorization.',
    schema: historyQuerySchema,
  }) };
}
