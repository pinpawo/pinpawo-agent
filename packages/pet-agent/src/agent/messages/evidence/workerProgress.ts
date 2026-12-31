import { AIMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { readInvocationOutput } from '../../../subagent/guardStop';
import { readMessageToolCalls } from '../../../utils/messages';
import {
  getAgentMessageMetadata, isSyntheticAgentMessage, setAgentMessageDelegationScope, type DelegationMessageScope,
} from '../metadata';
import { toolProtocolSafeMessages } from '../protocol';
import { queryAgentMessages } from '../query';

function publishable(message: BaseMessage) {
  return !isSyntheticAgentMessage(message) && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget';
}

// A call ID can be reused by a later turn. Check the entire adjacent batch,
// allowing out-of-order receipts, before copying or exposing any part of it.
export function noteBatches(messages: readonly BaseMessage[]) {
  const rows = toolProtocolSafeMessages(messages);
  return rows.flatMap((row, index) => {
    if (!AIMessage.isInstance(row) || !publishable(row) || !row.text.trim()) return [];
    const calls = readMessageToolCalls(row);
    if (!calls.length || new Set(calls.map(call => call.id)).size !== calls.length) return [];
    const results: ToolMessage[] = [];
    for (let i = index + 1; i < rows.length; i++) {
      const result = rows[i];
      if (!ToolMessage.isInstance(result)) break;
      if (!publishable(result) || !calls.some(call => call.id === result.tool_call_id
        && (!result.name || result.name === call.name))) return [];
      results.push(result);
    }
    // toolProtocolSafeMessages already checks that every call ID has a receipt.
    return results.length === calls.length ? [{ row, calls, results }] : [];
  });
}

export type WorkerEvidence = (AIMessage | ToolMessage)[];

/** Keep native identities and public fields only. The private checkpoint owns
 * reasoning, usage, tool artifacts and the rest of the Worker transcript. */
export function collectWorkerEvidence(messages: readonly BaseMessage[], scope: DelegationMessageScope): WorkerEvidence {
  const selected = queryAgentMessages(messages).delegation(scope).select().messages;
  const evidence: WorkerEvidence = [];
  for (const { row, calls, results } of noteBatches(selected)) {
    const note = new AIMessage({ id: row.id, content: row.text,
      tool_calls: row.tool_calls?.map(({ id, name, args }) => ({ id, name, args })) });
    // A provider may have supplied only raw calls (for example, invalid JSON
    // that received a real error). Preserve that protocol without its metadata.
    if (!note.tool_calls?.length) {
      note.additional_kwargs.tool_calls = calls.map(({ id, name, args }) => ({
        id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
      }));
    }
    evidence.push(note, ...results.map(result => new ToolMessage({
      id: result.id, name: result.name, tool_call_id: result.tool_call_id, content: result.text, status: result.status,
    })));
  }
  // Inspect the original tail, never a prior AI turn left behind by protocol filtering.
  const tail = selected.at(-1);
  const text = readInvocationOutput(tail);
  if (tail && text && publishable(tail)) evidence.push(new AIMessage({ id: tail.id, content: text }));
  for (const row of evidence) setAgentMessageDelegationScope(row, scope);
  return evidence;
}
