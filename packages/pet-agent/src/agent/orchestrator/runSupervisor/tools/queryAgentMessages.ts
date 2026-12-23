import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { z } from 'zod';
import { readMessageToolCalls } from '../../../../utils/messages';
import { delegationMessageScopesEqual, getAgentMessageDelegationScope, getAgentMessageMetadata, queryAgentMessages,
  toolProtocolSafeMessages, type DelegationMessageScope } from '../../../messages';
import { takeDeliveredViews } from '../../messageViews/workerRecords';
import type { RunSupervisorInput } from '../runner';

export const QUERY_AGENT_MESSAGES = 'query_agent_messages';

// A provider can reuse IDs in later turns of a single delegation. Pair only
// consecutive receipts from the same complete batch, in the caller's order.
function pairedCalls(messages: readonly BaseMessage[]) {
  const rows = toolProtocolSafeMessages(messages);
  return rows.flatMap((message, index) => {
    if (!AIMessage.isInstance(message)) return [];
    const calls = readMessageToolCalls(message);
    if (!calls.length) return [];
    const results = new Map<string, ToolMessage>();
    for (let i = index + 1; i < rows.length; i++) {
      const result = rows[i];
      if (!ToolMessage.isInstance(result)) break;
      results.set(result.tool_call_id, result);
    }
    return calls.flatMap(call => {
      const result = results.get(call.id);
      return result && (!result.name || result.name === call.name) ? [{ call, result }] : [];
    });
  });
}

// The supplied messages have already passed Worker scope and budget selection.
function records(messages: readonly BaseMessage[], current: DelegationMessageScope, id?: string, full = false) {
  const history = queryAgentMessages(messages).workerHistory(current.lane).select();
  const groups = new Map<string, { scope: DelegationMessageScope; rows: BaseMessage[] }>();
  for (const message of history.messages) {
    const scope = getAgentMessageDelegationScope(message);
    if (!scope || (id && scope.delegationId !== id) || getAgentMessageMetadata(message).runtimeNotice === 'subagent_budget') continue;
    const key = JSON.stringify([scope.runId, scope.delegationId]);
    const group = groups.get(key);
    if (group) group.rows.push(message);
    else groups.set(key, { scope, rows: [message] });
  }
  return [...groups.values()].flatMap(({ scope, rows }) => {
    const pairs = pairedCalls(rows).map(({ call, result }) => {
      const text = result.text;
      const output = !full && text.length > 1024 ? text.slice(0, 512) + '\n[…truncated…]\n' + text.slice(-512) : text;
      return { tool: call.name, args: call.args, status: result.status, output,
        ...(full && { call_id: call.id }) };
    });
    return pairs.length ? [{ scope, period: delegationMessageScopesEqual(current, scope) ? 'current' : 'previous', pairs }] : [];
  });
}

export function createHistoryTools(input: Pick<RunSupervisorInput, 'messages' | 'runId'>) {
  const views = takeDeliveredViews(input.messages, input.runId);
  if (!views.length) return {};
  return { queryAgentMessages: tool(({ delegation_id, detail }) => {
    const tool_records = views.flatMap(({ scope, messages }) =>
      records(messages, scope, delegation_id, detail === 'full'));
    return JSON.stringify({ tool_records, ...(!tool_records.length && {
      note: 'No matching tool records are visible. This does not prove an operation never ran.',
    }) });
  }, {
    name: QUERY_AGENT_MESSAGES,
    description: 'After delegate_capability returns, inspect retained tool calls and results from the latest deliveries and earlier work visible to those Workers on the same items. Cannot rerun work or check live state.',
    schema: z.object({
      delegation_id: z.string().min(1).optional().describe('Limit to one delivery.scope.delegationId. Omit to see earlier and latest records grouped separately.'),
      detail: z.enum(['compact', 'full']).optional().describe('Compact by default. Full includes call IDs and unabridged result text.'),
    }).strict(),
  }) };
}
