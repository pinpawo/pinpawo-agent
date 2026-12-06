import type { BaseMessage } from '@langchain/core/messages';
import { readCapabilityExecutionCall } from '../executionMessages';
import { delegateCapabilitySchema, pendingDelegationSchema, type SelectedWork } from '../runSupervisor/protocol';

/** Read the selected work for the current native Supervisor request. */
export function readDelegationHandoff(state: {
  messages: readonly BaseMessage[];
  runId: unknown;
  taskId: unknown;
  runPendingDelegation?: unknown;
}, toolCallId?: string): SelectedWork | null {
  const last = state.messages.at(-1);
  const native = last && readCapabilityExecutionCall(last);
  if (!native || native.metadata.source !== 'supervisor' || native.metadata.runId !== state.runId
    || native.metadata.taskId !== state.taskId || (toolCallId !== undefined && native.call.id !== toolCallId)
    || !delegateCapabilitySchema.safeParse(native.call.args).success) return null;

  const pending = pendingDelegationSchema.safeParse(state.runPendingDelegation).data;
  if (!pending || pending.runId !== state.runId || pending.taskId !== state.taskId || pending.toolCallId !== native.call.id) return null;
  const { item, briefing, goal, origin } = pending;
  return { item, briefing, goal, origin };
}
