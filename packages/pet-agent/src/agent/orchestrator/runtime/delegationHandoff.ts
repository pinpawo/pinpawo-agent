import type { BaseMessage } from '@langchain/core/messages';
import { readCapabilityExecutionCall } from '../executionMessages';
import { delegateCapabilitySchema, pendingDelegationSchema, readLegacySelectedWork, type SelectedWork } from '../runSupervisor/protocol';

/** Resolve the current native request and its trusted handoff, including a paused legacy call. */
export function readDelegationHandoff(state: {
  messages: readonly BaseMessage[];
  runId: unknown;
  taskId: unknown;
  runPendingDelegation?: unknown;
}, toolCallId?: string): SelectedWork | null {
  const last = state.messages.at(-1);
  const native = last && readCapabilityExecutionCall(last);
  if (!native || native.metadata.source !== 'supervisor' || native.metadata.runId !== state.runId
    || native.metadata.taskId !== state.taskId || (toolCallId !== undefined && native.call.id !== toolCallId)) return null;

  if (state.runPendingDelegation == null) return readLegacySelectedWork(native.call.args) ?? null;

  const handoff = pendingDelegationSchema.safeParse(state.runPendingDelegation).data;
  if (!handoff || handoff.toolCallId !== native.call.id || handoff.runId !== state.runId || handoff.taskId !== state.taskId) return null;
  const args = delegateCapabilitySchema.safeParse(native.call.args).data;
  return args ? { ...args, goal: handoff.goal, origin: handoff.origin } : null;
}
