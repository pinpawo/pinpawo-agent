import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { readMessageToolCalls } from '../../../utils/messages';
import { getAgentMessageMetadata, isSyntheticAgentMessage, type DelegationMessageScope } from '../metadata';
import { toolProtocolSafeMessages } from '../protocol';
import { queryAgentMessages } from '../query';

function publishable(message: BaseMessage, owner: string) {
  const meta = getAgentMessageMetadata(message);
  return meta.owner === owner && !isSyntheticAgentMessage(message) && meta.runtimeNotice !== 'subagent_budget';
}

// A note describes the Worker's progress, not proof of the call it accompanies.
// Publish just that turn's complete batch, never adjacent calls or provider state.
function progressNotes(batch: readonly BaseMessage[], owner: string) {
  // Check ownership inside each batch. Dropping individual rows first could pair
  // a note with a later receipt that reused the same call ID.
  const rows = toolProtocolSafeMessages(batch);
  return rows.flatMap((row, index) => {
    if (!AIMessage.isInstance(row) || !publishable(row, owner) || !row.text.trim()) return [];
    const calls = readMessageToolCalls(row);
    if (!calls.length || new Set(calls.map(call => call.id)).size !== calls.length) return [];
    const results = [];
    for (let i = index + 1; i < rows.length; i++) {
      const result = rows[i];
      if (!ToolMessage.isInstance(result)) break;
      if (!publishable(result, owner) || !calls.some(call => call.id === result.tool_call_id
        && (!result.name || result.name === call.name))) return [];
      results.push({
        type: 'tool' as const, name: result.name, tool_call_id: result.tool_call_id,
        content: result.text, status: result.status,
      });
    }
    // toolProtocolSafeMessages already checks that every call ID has a receipt.
    if (results.length !== calls.length) return [];
    return [{ message: { type: 'ai' as const, content: row.text, tool_calls: calls }, results }];
  });
}

// An approval can resume in a different environment and later switch back.
// Each note has its own provenance. The final answer may use the whole delegation.
export function collectWorkerEvidence(messages: readonly BaseMessage[], scope: DelegationMessageScope, owner: string) {
  const rows = queryAgentMessages(messages).delegation(scope).select().messages;
  return {
    notes: progressNotes(rows, owner),
    publishDelivery: rows.length > 0 && rows.every(row => getAgentMessageMetadata(row).owner === owner),
  };
}

export type WorkerEvidence = ReturnType<typeof collectWorkerEvidence>;
