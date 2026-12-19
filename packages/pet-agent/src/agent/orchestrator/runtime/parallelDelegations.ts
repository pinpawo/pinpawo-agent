import { AIMessage, RemoveMessage, ToolMessage } from '@langchain/core/messages';
import { Command, END, Send, type LangGraphRunnableConfig, type StateSnapshot } from '@langchain/langgraph';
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

export function parallelReturn(state: CapabilityTask, receipt: ToolMessage, config: LangGraphRunnableConfig,
  grants?: SessionToolAuthorizationState) {
  const taskId = config.executionInfo?.taskId;
  if (!taskId) throw new Error('Parallel delegation requires a LangGraph task ID.');
  const request = state.messages.at(-1)!;
  if (!readCapabilityExecutionPairs([request, receipt]).length) throw new Error('Unpaired parallel delegation result.');
  const result = new ToolMessage({ ...receipt, id: receiptId(state.runId, taskId) });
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

function receiptId(runId: string, taskId: string) {
  return identity('parallel-receipt', runId, taskId);
}

/** A completed Send can still have an interrupt while a sibling waits. Only
 * a paired receipt for that exact task proves it has settled. getState()
 * already includes the task outputs, even before the whole step commits. */
export function settledBranches({ values, tasks }: StateSnapshot) {
  const active = new Map(tasks.filter(task => task.name === 'capability')
    .map(task => [receiptId(values.runId, task.id), task.id]));
  if (!active.size) return [];
  return readCapabilityExecutionPairs(values.messages).flatMap(({ metadata, callMessage, resultMessage }) => {
    const taskId = resultMessage.id && active.get(resultMessage.id);
    return taskId && metadata.runId === values.runId ? [{ taskId, messages: [callMessage, resultMessage] }] : [];
  });
}
