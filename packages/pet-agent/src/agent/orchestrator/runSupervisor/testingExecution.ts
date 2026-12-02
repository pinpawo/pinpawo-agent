import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata } from '../../messages';
import type { OrchestratorStateType } from '../state';
import { readCapabilityExecutionCall } from '../executionMessages';
import { buildDelegationTask } from './delegateCapabilityTool';
import { delegateCapabilitySchema, type DelegateCapabilityArgs, type CapabilityExecutionInput } from './protocol';
import { SupervisorDecisionError, identity, type SupervisorControlContext } from './controlContext';
import { selectPlannedDelegation } from './workQueue';
import { currentSupervisorTask } from './state';

export function buildCapabilityExecutionInput(
  context: Pick<SupervisorControlContext, 'state' | 'runId' | 'allowedCapabilityNames'>,
  args: DelegateCapabilityArgs,
  callId: string,
): CapabilityExecutionInput {
  const target = selectPlannedDelegation(context.state, callId);
  if (!target) throw new SupervisorDecisionError('There is no planned task to execute.');
  const { userRequest: _userRequest, ...task } = buildDelegationTask(target, args);
  if (!context.allowedCapabilityNames.includes(task.capability)) throw new SupervisorDecisionError('Capability is no longer available.');
  return { ...task, delegationId: identity('delegation', context.runId, callId) };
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
  const current = currentSupervisorTask(state.runSupervisorState);
  if (!call.id || !current) throw new Error('Capability call has no current plan task.');
  if (state.messages.some((message) => ToolMessage.isInstance(message)
    && !getAgentMessageMetadata(message).lane && message.tool_call_id === call.id)) {
    throw new Error('Capability call already has a result.');
  }
  return { id: call.id, ...buildCapabilityExecutionInput({
    state: state.runSupervisorState, runId: state.runId,
    allowedCapabilityNames: state.runSupervisorState.plan.map(task => task.capability),
  }, delegateCapabilitySchema.parse(call.args), call.id) };
}
