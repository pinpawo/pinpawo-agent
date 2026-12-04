import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata } from '../../../src/agent/messages';
import type { OrchestratorStateType } from '../../../src/agent/orchestrator/state';
import { readCapabilityExecutionCall } from '../../../src/agent/orchestrator/executionMessages';
import { selectedWorkSchema, type SelectedWork } from '../../../src/agent/orchestrator/runSupervisor/protocol';
import { identity } from '../../../src/agent/orchestrator/runSupervisor/controlContext';

/** Test-only projection of the already resolved native call. */
export function executionForFixture(work: SelectedWork, runId: string, callId: string) {
  return {
    workItemId: work.item.id,
    ...(work.origin.source === 'independent' ? { independent: true as const } : {}),
    delegationId: identity('delegation', runId, callId),
    capability: work.item.capability, task: work.item.objective, briefing: work.briefing,
  };
}

/** Read the actual checkpointed invocation, not a second pending-call register. */
export function readCapabilityCall(state: Pick<OrchestratorStateType, 'messages' | 'runId' | 'taskId' | 'runSupervisorState'>) {
  const message = state.messages.filter((message) => AIMessage.isInstance(message)
    && !getAgentMessageMetadata(message).lane
    && getAgentMessageMetadata(message).runId === state.runId
    && message.tool_calls?.some((call) => call.name === 'delegate_capability')).at(-1);
  if (!AIMessage.isInstance(message) || message.tool_calls?.length !== 1
    || getAgentMessageMetadata(message).taskId !== state.taskId) {
    throw new Error('Expected a current Capability tool call.');
  }
  const call = message.tool_calls[0];
  const invocation = readCapabilityExecutionCall(message);
  if (!invocation) throw new Error('Expected a current Capability tool call.');
  if (!call.id) throw new Error('Capability call has no identity.');
  if (state.messages.some((message) => ToolMessage.isInstance(message)
    && !getAgentMessageMetadata(message).lane && message.tool_call_id === call.id)) {
    throw new Error('Capability call already has a result.');
  }
  return { id: call.id, ...executionForFixture(selectedWorkSchema.parse(call.args), state.runId, call.id) };
}
