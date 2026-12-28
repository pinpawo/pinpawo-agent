import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { readMessageToolCalls } from '../../../utils/messages';
import { getAgentMessageMetadata, isSyntheticAgentMessage, type DelegationMessageScope } from '../metadata';
import { toolProtocolSafeMessages } from '../protocol';
import { queryAgentMessages } from '../query';

function publishable(message: BaseMessage) {
  return !isSyntheticAgentMessage(message) && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget';
}

// A note describes the Worker's progress, not proof of the call it accompanies.
// Publish just that turn's complete batch, never adjacent calls or provider state.
export function collectWorkerEvidence(messages: readonly BaseMessage[], scope: DelegationMessageScope) {
  const selected = queryAgentMessages(messages).delegation(scope).select();
  const rows = toolProtocolSafeMessages(selected.messages);
  return rows.flatMap((row, index) => {
    if (!AIMessage.isInstance(row) || !publishable(row) || !row.text.trim()) return [];
    const calls = readMessageToolCalls(row);
    if (!calls.length || new Set(calls.map(call => call.id)).size !== calls.length) return [];
    const results = [];
    for (let i = index + 1; i < rows.length; i++) {
      const result = rows[i];
      if (!ToolMessage.isInstance(result)) break;
      if (!publishable(result) || !calls.some(call => call.id === result.tool_call_id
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

export type WorkerEvidence = ReturnType<typeof collectWorkerEvidence>;
