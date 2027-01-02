import type { BaseMessage } from '@langchain/core/messages';
import { identity } from '../runSupervisor/controlContext';
import { readCapabilityExecutionCall } from '../executionMessages';
import { delegateCapabilitySchema, pendingDelegationSchema, type CapabilityExecutionInput, type SelectedWork } from '../runSupervisor/protocol';

/** Read the selected work for the current native Supervisor request. */
export function readDelegationHandoff(state: {
  messages: readonly BaseMessage[];
  runId: unknown;
  runPendingDelegation?: unknown;
}, toolCallId?: string): SelectedWork | null {
  const last = state.messages.at(-1);
  const native = last && readCapabilityExecutionCall(last);
  if (!native || native.metadata.source !== 'supervisor' || native.metadata.runId !== state.runId
    || (toolCallId !== undefined && native.call.id !== toolCallId)) return null;
  const args = delegateCapabilitySchema.safeParse(native.call.args).data;

  const pending = pendingDelegationSchema.safeParse(state.runPendingDelegation).data;
  if (!pending || pending.runId !== state.runId || pending.toolCallId !== native.call.id) return null;
  const { item, briefing } = pending;
  if (!args || args.item !== item.id || (args.briefing ?? '') !== briefing) return null;
  return { item, briefing };
}

// A provider can repeat a call ID even after its dispatch has left model context.
// The pre-dispatch iteration is stable across approval resume and shared
// by parallel branches, whose individual call IDs distinguish them.
export function delegationIdForCall(runId: string, iteration: number, callId: string) {
  return identity('delegation', runId, String(iteration), callId);
}

export function capabilityExecutionInput(
  { item, briefing }: SelectedWork, runId: string, iteration: number, callId: string,
): CapabilityExecutionInput {
  return {
    workItemId: item.id,
    delegationId: delegationIdForCall(runId, iteration, callId),
    capability: item.capability, task: item.objective, briefing,
  };
}
