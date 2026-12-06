import type { OrchestratorStateType } from '../state';
import { readCapabilityExecutionCall } from '../executionMessages';
import { readDelegationHandoff } from '../runtime/delegationHandoff';
import type { SelectedWork } from './protocol';
import { identity } from './controlContext';

/** Test-only projection of the already resolved native call. */
export function executionForFixture(work: SelectedWork, runId: string, callId: string) {
  return {
    workItemId: work.item.id,
    ...(work.origin.source === 'independent' ? { independent: true as const } : {}),
    delegationId: identity('delegation', runId, callId),
    capability: work.item.capability, task: work.item.objective, briefing: work.briefing,
  };
}

/** Read the current native invocation through the same trusted handoff as Root. */
export function readCapabilityCall(state: Pick<OrchestratorStateType, 'messages' | 'runId' | 'taskId' | 'runSupervisorState'> & {
  runPendingDelegation?: unknown;
}) {
  const message = state.messages.at(-1);
  const callId = message && readCapabilityExecutionCall(message)?.call.id;
  const work = callId && readDelegationHandoff(state, callId);
  if (!callId || !work) throw new Error('Expected a current Capability tool call.');
  return { id: callId, ...executionForFixture(work, state.runId, callId) };
}
