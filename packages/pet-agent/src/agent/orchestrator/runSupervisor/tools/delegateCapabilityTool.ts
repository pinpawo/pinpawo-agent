import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import type { ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { WorkQueueError, type WorkItem, type WorkQueue } from '../../../workQueue/queue';
import { createWorkQueueTools } from '../../../workQueue/tools';
import { mergeCapabilityDisclosure } from '../capabilityDisclosure';
import type { PendingDelegation } from '../protocol';
import type { RunSupervisorInput } from '../runner';
import { supervisorSnapshot } from '../state';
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
  { runId, userRequest }: Pick<RunSupervisorInput, 'runId' | 'userRequest'>, toolCallId: string,
): PendingDelegation {
  // A previous turn's saved goal can contain a temporary instruction to wait.
  // Entry resolved this turn's request. History and the selected item supply context.
  return {
    runId, toolCallId,
    item: { id, capability, objective }, briefing: briefing ?? '', goal: userRequest,
  };
}

type DelegationRuntime = ToolRuntime<{ messages: BaseMessage[]; disclosedCapabilityNames: string[] }>;

/** The native request and queue share one checkpoint. Parallel workers each
 * get their own selection when Root fans out the batch. */
export function delegationHandoff(input: RunSupervisorInput, queue: WorkQueue, messages: BaseMessage[],
  disclosed: readonly string[], pending: PendingDelegation | null) {
  return new Command({ graph: Command.PARENT, goto: pending ? 'capability' : 'parallel', update: {
    runPendingDelegation: pending,
    runSupervisorState: supervisorSnapshot(input, queue),
    runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, disclosed),
    messages: pending ? delegationMessages(input.runId, messages, pending.toolCallId)
      : supervisorWorkMessages(input.runId, messages, true),
  } });
}

export function createSupervisorWorkTools(input: RunSupervisorInput, queue: WorkQueue, messageCount: number) {
  return createWorkQueueTools(queue, (item, briefing, runtime: DelegationRuntime) => {
    if (input.delegationBudgetReached || input.remainingDelegations === 0) {
      throw new WorkQueueError('The run has reached its execution limit. Answer using the available results.');
    }
    const { state, toolCallId } = runtime;
    return delegationHandoff(input, queue, state.messages.slice(messageCount), state.disclosedCapabilityNames,
      selectDelegation(item, briefing, input, toolCallId));
  }, input.catalog.capabilityNames);
}
