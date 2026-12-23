import type { OrchestratorStateType } from '../state';
import { readCapabilityExecutionCall } from '../executionMessages';
import { capabilityExecutionInput, readDelegationHandoff } from '../runtime/delegationHandoff';

/** Read the current native invocation through the same trusted handoff as Root. */
export function readCapabilityCall(state: Pick<OrchestratorStateType, 'messages' | 'runId' | 'runIterationCount'> & {
  runPendingDelegation?: unknown;
}) {
  const message = state.messages.at(-1);
  const callId = message && readCapabilityExecutionCall(message)?.call.id;
  const work = callId && readDelegationHandoff(state, callId);
  if (!callId || !work) throw new Error('Expected a current Capability tool call.');
  return { id: callId, ...capabilityExecutionInput(work, state.runId, state.runIterationCount, callId) };
}
