import type { BaseMessage } from '@langchain/core/messages';
import { readCapabilityExecutionCall } from '../executionMessages';
import { delegateCapabilitySchema, legacyDelegationArgsSchema, pendingDelegationSchema, readLegacySelectedWork, type SelectedWork } from '../runSupervisor/protocol';

const legacyPendingDelegationSchema = pendingDelegationSchema.omit({ item: true, briefing: true });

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

  const pending = pendingDelegationSchema.safeParse(state.runPendingDelegation).data;
  const handoff = pending ?? legacyPendingDelegationSchema.safeParse(state.runPendingDelegation).data;
  if (!handoff || handoff.runId !== state.runId || handoff.taskId !== state.taskId || handoff.toolCallId !== native.call.id) return null;
  const { goal, origin } = handoff;

  if (pending) {
    const { item, briefing } = pending;
    return delegateCapabilitySchema.safeParse(native.call.args).success ? { item, briefing, goal, origin } : null;
  }

  // The preceding checkpoint format split work between the accepted call and Root state.
  const args = legacyDelegationArgsSchema.safeParse(native.call.args).data;
  return args ? { ...args, goal, origin } : null;
}
