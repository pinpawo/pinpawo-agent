import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { readMessageToolCalls } from '../../../utils/messages';
import {
  EVIDENCE_LANE, getAgentMessageMetadata, isSyntheticAgentMessage, queryAgentMessages,
  setAgentMessageMetadata, toolProtocolSafeMessages, type DelegationMessageScope,
} from '../../messages';
import type { CapabilityExecutionInput } from '../runSupervisor/protocol';

function publishable(message: BaseMessage, owner: string) {
  const meta = getAgentMessageMetadata(message);
  return meta.owner === owner && !isSyntheticAgentMessage(message) && meta.runtimeNotice !== 'subagent_budget';
}

// A note describes the Worker's progress, not proof of the call it accompanies.
// Publish just that turn's complete batch, never adjacent calls or provider state.
export function workerProgress(messages: readonly BaseMessage[], scope: DelegationMessageScope, owner: string) {
  // Check ownership inside each batch. Dropping individual rows first could pair
  // a note with a later receipt that reused the same call ID.
  const rows = toolProtocolSafeMessages(queryAgentMessages(messages).delegation(scope).select().messages);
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

export type WorkerEvidence = {
  scope: DelegationMessageScope;
  worker_progress: ReturnType<typeof workerProgress>;
};

export function evidenceMessages(input: CapabilityExecutionInput, owner: string, evidence?: WorkerEvidence) {
  if (!evidence?.worker_progress.length) return [];
  const { scope } = evidence;
  return [setAgentMessageMetadata(new HumanMessage({
    id: `evidence:${scope.delegationId}`, content: JSON.stringify(evidence),
  }), {
    lane: EVIDENCE_LANE, synthetic: true, owner, workItemId: input.workItemId,
    capability: input.capability, task: input.task, runId: scope.runId, delegationId: scope.delegationId,
  })];
}
