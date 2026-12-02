import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { setAgentMessageMetadata } from '../../messages';
import { DELEGATE_CAPABILITY_TOOL_NAME } from '../executionMessages';
import { mergeCapabilityDisclosure } from './capabilityDisclosure';
import { SupervisorDecisionError, type SupervisorControlContext } from './controlContext';
import { supervisorControlContext } from './input';
import { delegateCapabilitySchema, type CapabilityWorkRequest } from './protocol';
import type { RunSupervisorInput } from './runner';
import { acceptanceGoal, currentSupervisorTask, type SupervisorAgentState } from './state';
import { supervisorWorkMessages } from './workMessages';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';

/** A plan is one source of work, not a requirement of the execution tool. */
export function selectPlannedWork(state: SupervisorAgentState['runSupervisorState']): CapabilityWorkRequest {
  const item = currentSupervisorTask(state);
  if (!item) throw new SupervisorDecisionError('There is no planned task to execute.');
  return { capability: item.capability, task: item.objective, userRequest: acceptanceGoal(state), planItemId: item.id };
}

export function delegationMessages(context: SupervisorControlContext, messages: BaseMessage[], work: CapabilityWorkRequest) {
  const records = supervisorWorkMessages(context, messages, true);
  const call = records.at(-1);
  if (!AIMessage.isInstance(call)) throw new Error('Capability handoff requires its native tool call.');
  // Facts belong to this call; checkpoint/resume keeps the same work without
  // another plan lookup or another Root state channel.
  setAgentMessageMetadata(call, { capabilityWork: work });
  return records;
}

/** Supervisor's model requests work; the existing Root ToolNode executes it. */
export function createRequestCapabilityTool(input: RunSupervisorInput, messageCount: number) {
  const context = supervisorControlContext(input);
  return tool((_args, runtime: ToolRuntime<SupervisorAgentState & { messages: BaseMessage[] }>) => {
    const state = runtime.state;
    const work = selectPlannedWork(state.runSupervisorState);
    return new Command({ graph: Command.PARENT, goto: 'capability', update: {
      runSupervisorState: state.runSupervisorState,
      runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, state.disclosedCapabilityNames),
      messages: delegationMessages(context, state.messages.slice(messageCount), work),
    } });
  }, {
    name: DELEGATE_CAPABILITY_TOOL_NAME, schema: delegateCapabilitySchema, verboseParsingErrors: true,
    description: 'Prepare a briefing for the current plan item and hand it to the selected Capability. After it returns, judge the result.',
  });
}
