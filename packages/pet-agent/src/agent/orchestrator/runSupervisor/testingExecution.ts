import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata } from '../../messages';
import type { OrchestratorStateType } from '../state';
import { readCapabilityExecutionCall } from '../executionMessages';
import { delegateCapabilitySchema, type DelegateCapabilityArgs, type CapabilityExecutionInput } from './protocol';
import { SupervisorDecisionError, identity, type SupervisorControlContext } from './controlContext';
import { readDelegationRequest } from './delegationRequest';
import { currentSupervisorTask } from './state';

export function buildCapabilityExecutionInput(
  context: Pick<SupervisorControlContext, 'state' | 'runId' | 'allowedCapabilityNames'>,
  args: DelegateCapabilityArgs,
  callId: string,
): CapabilityExecutionInput & { planItemId: string } {
  const item = currentSupervisorTask(context.state);
  if (!item) throw new SupervisorDecisionError('There is no planned task to execute.');
  if (!context.allowedCapabilityNames.includes(item.capability)) throw new SupervisorDecisionError('Capability is no longer available.');
  return { planItemId: item.id, task: item.objective, capability: item.capability, briefing: args.briefing,
    delegationId: identity('delegation', context.runId, callId) };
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
  if (!call.id) throw new Error('Capability call has no id.');
  if (state.messages.some((message) => ToolMessage.isInstance(message)
    && !getAgentMessageMetadata(message).lane && message.tool_call_id === call.id)) {
    throw new Error('Capability call already has a result.');
  }
  const { request: { item, planned } } = readDelegationRequest(message);
  return { id: call.id, ...(planned ? { planItemId: item.id } : {}),
    capability: item.capability, task: item.objective, briefing: delegateCapabilitySchema.parse(call.args).briefing,
    delegationId: identity('delegation', state.runId, call.id) };
}
