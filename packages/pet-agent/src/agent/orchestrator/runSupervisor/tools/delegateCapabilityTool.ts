import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { Command, getCurrentTaskInput } from '@langchain/langgraph';
import { createWorkQueue, WorkQueueError, type WorkItem, type WorkQueueSnapshot } from '../../../workQueue/queue';
import { createWorkQueueTools } from '../../../workQueue/tools';
import { mergeCapabilityDisclosure } from '../capabilityDisclosure';
import type { PendingDelegation } from '../protocol';
import type { RunSupervisorInput } from '../runner';
import { supervisorSnapshot } from '../state';
import { createHistoryTools } from './queryAgentMessages';
import { supervisorWorkMessages } from '../workMessages';

export function delegationMessages(runId: string, messages: BaseMessage[], callId: string) {
  const records = supervisorWorkMessages(runId, messages, true);
  const request = records.at(-1);
  if (!AIMessage.isInstance(request) || request.tool_calls?.length !== 1 || request.tool_calls[0].id !== callId) {
    throw new Error('Capability handoff requires exactly its native tool call.');
  }
  return records;
}

export function selectDelegation(
  { id, capability, objective }: WorkItem, briefing: string | undefined,
  runId: string, toolCallId: string,
): PendingDelegation {
  return { runId, toolCallId, item: { id, capability, objective }, briefing: briefing ?? '' };
}

type DelegationState = { messages: BaseMessage[]; disclosedCapabilityNames: string[]; workQueue: WorkQueueSnapshot };

/** The native request and queue share one checkpoint. Parallel workers each
 * get their own selection when Root fans out the batch. */
export function delegationHandoff(input: RunSupervisorInput, queue: WorkQueueSnapshot, messages: BaseMessage[],
  disclosed: readonly string[], pending: PendingDelegation | null) {
  return new Command({ graph: Command.PARENT, goto: pending ? 'capability' : 'parallel', update: {
    runPendingDelegation: pending,
    runSupervisorState: supervisorSnapshot(input.runId, queue),
    runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, disclosed),
    messages: pending ? delegationMessages(input.runId, messages, pending.toolCallId)
      : supervisorWorkMessages(input.runId, messages, true),
  } });
}

export function createSupervisorWorkTools(input: RunSupervisorInput, messageCount: number) {
  const tools = createWorkQueueTools<DelegationState, Command>({
    read: ({ state }) => createWorkQueue(state.workQueue),
    commit: (queue, receipt) => new Command({ update: { workQueue: queue.snapshot(), messages: [receipt] } }),
  }, (item, briefing, runtime) => {
    if (input.delegationBudgetReached || input.remainingDelegations === 0) {
      throw new WorkQueueError('The run has reached its execution limit. Answer using the available results.');
    }
    const { state, toolCallId } = runtime;
    return delegationHandoff(input, state.workQueue, state.messages.slice(messageCount), state.disclosedCapabilityNames,
      selectDelegation(item, briefing, input.runId, toolCallId));
  }, input.catalog.capabilityNames);
  tools.updatePlan.description += ' Call update_plan alone. One call can include multiple changes.';
  tools.delegateCapability.description += ' To run work in parallel, group only delegate_capability calls for distinct, independent items whose actions cannot interfere.';
  // Index the published records once, but check each query against its tool step's plan.
  const history = createHistoryTools(input, {
    get: id => getCurrentTaskInput<DelegationState>().workQueue.items.find(item => item.id === id),
  });
  return { ...tools, ...history };
}
