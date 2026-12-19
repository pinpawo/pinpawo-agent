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
  { runId, userRequest }: RunSupervisorInput, toolCallId: string,
): PendingDelegation {
  // A previous turn's saved goal can contain a temporary instruction to wait.
  // Entry resolved this turn's request. History and the selected item supply context.
  return {
    runId, toolCallId,
    item: { id, capability, objective }, briefing: briefing ?? '', goal: userRequest,
  };
}

type DelegationRuntime = ToolRuntime<{ messages: BaseMessage[]; disclosedCapabilityNames: string[] }>;

/** Hand the selected item and the same queue snapshot to Root in one checkpoint. */
export function createSupervisorWorkTools(input: RunSupervisorInput, queue: WorkQueue, messageCount: number) {
  return createWorkQueueTools(queue, (item, briefing, runtime: DelegationRuntime) => {
    if (input.delegationBudgetReached) {
      throw new WorkQueueError('The run has reached its execution limit. Answer using the available results.');
    }
    const { state, toolCallId } = runtime;
    return new Command({ graph: Command.PARENT, goto: 'capability', update: {
      runPendingDelegation: selectDelegation(item, briefing, input, toolCallId),
      runSupervisorState: supervisorSnapshot(input, queue),
      runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, state.disclosedCapabilityNames),
      messages: delegationMessages(input.runId, state.messages.slice(messageCount), toolCallId),
    } });
  }, input.catalog.capabilityNames);
}
