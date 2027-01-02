import { AIMessage, RemoveMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { Command, END, Send, type LangGraphRunnableConfig } from '@langchain/langgraph';
import { getAgentMessageMetadata, setAgentMessageMetadata } from '../../messages';
import { DELEGATE_CAPABILITY_TOOL_NAME, readCapabilityExecutionPairs } from '../executionMessages';
import { identity } from '../runSupervisor/controlContext';
import { delegateCapabilitySchema } from '../runSupervisor/protocol';
import { createWorkQueue } from '../../workQueue/queue';
import { selectDelegation } from '../runSupervisor/tools/delegateCapabilityTool';
import type { OrchestratorStateType } from '../state';
import { ORCHESTRATOR_MAX_ITERATIONS } from './constants';
import { delegationIdForCall } from './delegationHandoff';

/** Each Send gets the same pre-dispatch history and only its own selection.
 * Publish one self-contained native call/receipt pair per completed task so
 * even a subset of the batch is valid tool history on a later user turn. */
export function dispatchParallel(state: OrchestratorStateType) {
  const batch = state.messages.at(-1);
  if (!AIMessage.isInstance(batch) || !batch.id || getAgentMessageMetadata(batch).source !== 'supervisor'
    || getAgentMessageMetadata(batch).runId !== state.runId || !state.workQueue || state.workQueueRunId !== state.runId
    || !batch.tool_calls || batch.tool_calls.length < 2
    || state.runIterationCount + batch.tool_calls.length > ORCHESTRATOR_MAX_ITERATIONS) {
    throw new Error('Invalid parallel Supervisor handoff.');
  }
  const queue = createWorkQueue(state.workQueue);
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
    const delegationId = delegationIdForCall(state.runId, state.runIterationCount, call.id);
    const request = new AIMessage({
      id: identity('parallel-request', delegationId), content: '', tool_calls: [call],
      additional_kwargs: { reasoning_content: '' },
    });
    setAgentMessageMetadata(request, { runId: state.runId, source: 'supervisor' });
    return new Send('capability', {
      ...state, parallel: true, messages: [...history, request],
      runPendingDelegation: selectDelegation(queue.select(item), briefing, state.runId, call.id),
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
  review?: Pick<OrchestratorStateType, 'sessionToolAuthorizations'> & { runRejectedActionKeys?: string[] },
  evidence: BaseMessage[] = []) {
  const taskId = config.executionInfo?.taskId;
  if (!taskId) throw new Error('Parallel delegation requires a LangGraph task ID.');
  const request = state.messages.at(-1)!;
  if (!readCapabilityExecutionPairs([request, receipt]).length) throw new Error('Unpaired parallel delegation result.');
  // Executed receipts already expose their final ID to the model. Only a
  // rejection before execution still needs a stable ID for this branch.
  const result = receipt.id ? receipt : new ToolMessage({ ...receipt, id: identity('parallel-receipt', state.runId, taskId) });
  return new Command({ goto: 'joinParallel', update: {
    messages: [request, result, ...evidence],
    ...(review && { ...review, sessionToolAuthorizations: { ...review.sessionToolAuthorizations, merge: true } }),
  } });
}

export function joinParallel(state: OrchestratorStateType) {
  return new Command({ goto: state.runTerminalError ? END : 'delegationBoundary' });
}
