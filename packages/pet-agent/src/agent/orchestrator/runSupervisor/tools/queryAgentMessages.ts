import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { getAgentMessageMetadata, queryAgentMessages } from '../../../messages';
import type { WorkQueue } from '../../../workQueue/queue';
import { readCapabilityExecutions } from '../../executionMessages';
import type { WorkerEvidence } from '../../messageViews/workerProgress';
import type { RunSupervisorInput } from '../runner';

export const QUERY_AGENT_MESSAGES = 'query_agent_messages';

function compact(text: string) {
  return text.length > 1024 ? text.slice(0, 512) + '\n[…truncated…]\n' + text.slice(-512) : text;
}

export function createHistoryTools(
  input: Pick<RunSupervisorInput, 'messages' | 'runId' | 'workerOwner' | 'catalog'>, queue: WorkQueue,
) {
  if (!input.workerOwner) return {};
  // An update_plan call can change the work while this tool is bound.
  const visible = queryAgentMessages(input.messages).evidence(message => {
    const meta = getAgentMessageMetadata(message);
    const item = typeof meta.workItemId === 'string' && queue.get(meta.workItemId);
    return !!item && item.status !== 'superseded' && meta.owner === input.workerOwner
      && item.objective === meta.task && item.capability === meta.capability
      && input.catalog.capabilityNames.includes(item.capability);
  });
  if (!visible.select().messages.length) return {};
  const latest = new Map(readCapabilityExecutions(input.messages)
    .map(({ execution }) => [execution.workItemId, execution.delegationId]));
  return { queryAgentMessages: tool(({ delegation_id, detail }) => {
    const tool_records = visible.select().messages.flatMap(message => {
      const meta = getAgentMessageMetadata(message);
      if (delegation_id && meta.delegationId !== delegation_id) return [];
      const { scope, worker_progress } = JSON.parse(message.text) as WorkerEvidence;
      const current = scope.runId === input.runId && latest.get(String(meta.workItemId)) === scope.delegationId;
      return [{ scope, period: current ? 'current' : 'previous',
        worker_progress: detail === 'full' ? worker_progress : worker_progress.map(note => ({
          message: note.message, results: note.results.map(r => ({ ...r, content: compact(r.content) })),
        })),
      }];
    });
    return JSON.stringify({ tool_records, ...(!tool_records.length && {
      note: 'No matching tool records are visible. This does not prove an operation never ran.',
    }) });
  }, {
    name: QUERY_AGENT_MESSAGES,
    description: 'Inspect Worker progress notes and their accompanying tool calls and results on these work items. Records may be incomplete. Cannot rerun work or check live state.',
    schema: z.object({
      delegation_id: z.string().min(1).optional().describe('Limit to one delivery.scope.delegationId. Omit to see earlier and latest records grouped separately.'),
      detail: z.enum(['compact', 'full']).optional().describe('Compact by default. Full includes unabridged result text.'),
    }).strict(),
  }) };
}
