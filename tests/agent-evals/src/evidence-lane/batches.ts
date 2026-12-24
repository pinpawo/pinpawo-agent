import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import {
  getAgentMessageMetadata, isSyntheticAgentMessage, queryAgentMessages,
  toolProtocolSafeMessages, type DelegationMessageScope,
} from '../../../../packages/pet-agent/src/agent/messages';
import { readMessageToolCalls } from '../../../../packages/pet-agent/src/utils/messages';

function internal(row: BaseMessage) {
  return isSyntheticAgentMessage(row) || getAgentMessageMetadata(row).runtimeNotice === 'subagent_budget';
}

// Text-only fixtures. Keep each note with its own complete, consecutive tool
// results, in message order. Never include provider reasoning or tool artifacts.
export function publishBatches(messages: BaseMessage[], scope: DelegationMessageScope) {
  const rows = toolProtocolSafeMessages(queryAgentMessages(messages).delegation(scope).select().messages);
  return rows.flatMap((row, i) => {
    if (!AIMessage.isInstance(row) || internal(row) || !row.text.trim()) return [];
    const calls = readMessageToolCalls(row);
    if (!calls.length || new Set(calls.map(c => c.id)).size !== calls.length) return [];
    const results: ToolMessage[] = [];
    for (let j = i + 1; j < rows.length; j++) {
      const result = rows[j];
      if (!ToolMessage.isInstance(result)) break;
      if (internal(result) || !calls.some(c => c.id === result.tool_call_id && (!result.name || c.name === result.name))) return [];
      results.push(result);
    }
    // Protocol validation already requires a reply for every call ID.
    if (results.length !== calls.length) return [];
    return [{
      message: { type: 'ai' as const, content: row.text, tool_calls: calls },
      results: results.map(r => ({
        type: 'tool' as const, name: r.name, tool_call_id: r.tool_call_id, content: r.text, status: r.status,
      })),
    }];
  });
}

export type WorkerBatch = ReturnType<typeof publishBatches>[number];
