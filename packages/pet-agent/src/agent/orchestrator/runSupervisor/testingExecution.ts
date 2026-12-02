import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { getAgentMessageMetadata } from '../../messages';
import type { OrchestratorStateType } from '../state';
import { readCapabilityExecutionCall } from '../executionMessages';
import { executionInput } from './delegateCapabilityTool';
import { capabilityWorkRequestSchema, delegateCapabilitySchema } from './protocol';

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
  if (!call.id) throw new Error('Capability call has no ID.');
  if (state.messages.some((message) => ToolMessage.isInstance(message)
    && !getAgentMessageMetadata(message).lane && message.tool_call_id === call.id)) {
    throw new Error('Capability call already has a result.');
  }
  return { id: call.id, ...executionInput(capabilityWorkRequestSchema.parse(invocation.metadata.capabilityWork),
    delegateCapabilitySchema.parse(call.args), state.runId, call.id) };
}
