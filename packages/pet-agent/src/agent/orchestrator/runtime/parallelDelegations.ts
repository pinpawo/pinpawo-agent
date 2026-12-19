import { AIMessage, RemoveMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { Command, END, messagesStateReducer, Send } from '@langchain/langgraph';
import type { CheckpointTuple } from '@langchain/langgraph-checkpoint';
import { getAgentMessageMetadata, setAgentMessageMetadata } from '../../messages';
import { DELEGATE_CAPABILITY_TOOL_NAME, readCapabilityExecutionPairs } from '../executionMessages';
import { buildDelegationStop } from '../interrupt/reviewStop';
import { identity } from '../runSupervisor/controlContext';
import { delegateCapabilitySchema } from '../runSupervisor/protocol';
import { createSupervisorQueue } from '../runSupervisor/state';
import { selectDelegation } from '../runSupervisor/tools/delegateCapabilityTool';
import type { OrchestratorStateType, SessionToolAuthorizationState } from '../state';
import { ORCHESTRATOR_MAX_ITERATIONS } from './constants';

/** Each Send gets the same pre-dispatch history and only its own selection.
 * Publish one self-contained native call/receipt pair per completed task so
 * even a subset of the batch is valid tool history on a later user turn. */
export function dispatchParallel(state: OrchestratorStateType) {
  const batch = state.messages.at(-1);
  const goal = state.runUserRequest;
  if (!AIMessage.isInstance(batch) || !batch.id || !goal || getAgentMessageMetadata(batch).source !== 'supervisor'
    || getAgentMessageMetadata(batch).runId !== state.runId || state.runSupervisorState.runId !== state.runId
    || !batch.tool_calls || batch.tool_calls.length < 2
    || state.runIterationCount + batch.tool_calls.length > ORCHESTRATOR_MAX_ITERATIONS) {
    throw new Error('Invalid parallel Supervisor handoff.');
  }
  const queue = createSupervisorQueue(state.runSupervisorState, state.runId);
  const history = state.messages.slice(0, -1);
  const seen = new Set<string>();
  const ids = new Set<string>();
  const sends = batch.tool_calls.map(call => {
    const { item, briefing = '' } = delegateCapabilitySchema.parse(call.args);
    if (call.name !== DELEGATE_CAPABILITY_TOOL_NAME || !call.id || ids.has(call.id) || seen.has(item)) {
      throw new Error('Invalid or duplicate parallel delegation.');
    }
    ids.add(call.id);
    seen.add(item);
    const request = new AIMessage({
      id: identity('parallel-request', state.runId, call.id), content: '', tool_calls: [call],
      additional_kwargs: { reasoning_content: '' },
    });
    setAgentMessageMetadata(request, { runId: state.runId, source: 'supervisor' });
    return new Send('capability', {
      ...state, parallel: true, messages: [...history, request],
      runPendingDelegation: selectDelegation(queue.select(item), briefing,
        { runId: state.runId, userRequest: goal }, call.id),
    });
  });
  return new Command({ goto: sends, update: {
    messages: [new RemoveMessage({ id: batch.id })],
    runIterationCount: state.runIterationCount + sends.length,
  } });
}

// Only a Send input carries this flag. It is not a persistent Root channel.
export type CapabilityTask = OrchestratorStateType & { parallel?: true };

export function parallelReturn(state: CapabilityTask, receipt: ToolMessage, grants?: SessionToolAuthorizationState) {
  const request = state.messages.at(-1)!;
  if (!readCapabilityExecutionPairs([request, receipt]).length) throw new Error('Unpaired parallel delegation result.');
  const result = new ToolMessage({ ...receipt, id: identity('parallel-receipt', state.runId, receipt.tool_call_id) });
  return new Command({ goto: 'joinParallel', update: {
    messages: [request, result],
    ...(grants && { sessionToolAuthorizations: { ...grants, merge: true } }),
  } });
}

export function joinParallel(state: OrchestratorStateType) {
  if (state.runTerminalError) return new Command({ goto: END });
  const stop = buildDelegationStop(state, state.messages);
  return stop ? new Command({ goto: END, update: { messages: [stop] } })
    : new Command({ goto: 'delegationBoundary' });
}

/** LangGraph stores successful Send writes before the superstep commits.
 * A new input discards unfinished tasks, whereas a native resume applies the
 * pending writes. Use the same stable IDs for both paths, never infer success
 * from a queued item, an unfinished task or just a model request. */
export function completedDelegationWrites(tuple: CheckpointTuple) {
  const completed = new Map<string, BaseMessage[]>();
  if (tuple.config.configurable?.checkpoint_ns) return completed;
  const runId = tuple.checkpoint.channel_values.runId;
  if (typeof runId !== 'string' || !runId) return completed;
  for (const [taskId, channel, value] of tuple.pendingWrites ?? []) {
    if (channel !== 'messages' || !Array.isArray(value) || value.length !== 2) continue;
    const [request, result] = value;
    if (!AIMessage.isInstance(request) || !ToolMessage.isInstance(result)
      || result.name !== DELEGATE_CAPABILITY_TOOL_NAME
      || result.id !== identity('parallel-receipt', runId, result.tool_call_id)
      || request.id !== identity('parallel-request', runId, result.tool_call_id)) continue;
    const [pair] = readCapabilityExecutionPairs(value);
    if (pair?.metadata.runId === runId) completed.set(taskId, value);
  }
  return completed;
}

export function withCompletedDelegations(tuple: CheckpointTuple, completed: Map<string, BaseMessage[]>): CheckpointTuple {
  if (!completed.size) return tuple;
  const { checkpoint } = tuple;
  const values = checkpoint.channel_values;
  const messages = messagesStateReducer(values.messages as BaseMessage[], [...completed.values()].flat());
  return { ...tuple, checkpoint: { ...checkpoint, channel_values: { ...values, messages } } };
}
