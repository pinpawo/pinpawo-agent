import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { isDeepStrictEqual } from 'node:util';
import { DELEGATE_CAPABILITY_TOOL_NAME } from '../../executionMessages';
import { mergeCapabilityDisclosure } from '../capabilityDisclosure';
import { SupervisorDecisionError, type SupervisorControlContext } from '../controlContext';
import { supervisorControlContext } from '../input';
import { selectedWorkSchema, type SelectedWork } from '../protocol';
import type { RunSupervisorInput } from '../runner';
import { acceptanceGoal, currentSupervisorTask, type SupervisorAgentState } from '../state';
import { supervisorWorkMessages } from '../workMessages';

export function delegationMessages(context: SupervisorControlContext, messages: BaseMessage[], callId: string) {
  const records = supervisorWorkMessages(context, messages, true);
  const request = records.at(-1);
  if (!AIMessage.isInstance(request) || request.tool_calls?.length !== 1 || request.tool_calls[0].id !== callId) {
    throw new Error('Capability handoff requires exactly its native tool call.');
  }
  return records;
}

function verifyDelegation(args: SelectedWork, state: SupervisorAgentState, input: RunSupervisorInput) {
  const independent = state.independentWork;
  const plan = state.runSupervisorState?.runId === input.runId ? state.runSupervisorState : null;
  const item = independent ?? (plan && currentSupervisorTask(plan));
  if (!item) throw new SupervisorDecisionError(plan ? 'There is no planned task to execute.' : 'Submit work before delegating it.');
  if (args.origin.source !== (independent ? 'independent' : 'plan')) {
    throw new SupervisorDecisionError('Use the confirmed work source.');
  }
  if (args.item.id !== item.id || args.item.capability !== item.capability || args.item.objective !== item.objective) {
    throw new SupervisorDecisionError('Use the confirmed work item ID, capability and objective.');
  }
  const goal = !independent && plan ? acceptanceGoal(plan) : input.userRequest;
  if (args.goal !== goal) {
    throw new SupervisorDecisionError('Use the current goal for the confirmed work.');
  }
  if (independent && args.briefing !== independent.briefing) {
    throw new SupervisorDecisionError('Use the exact briefing returned by submit_work.');
  }
}

type DelegationRuntime = ToolRuntime<SupervisorAgentState & { messages: BaseMessage[] }>;

/** Forward the original call once its work has been verified against Supervisor state. */
export function createDelegateCapabilityTool(input: RunSupervisorInput, messageCount: number) {
  return tool((args, runtime: DelegationRuntime) => {
    const state = runtime.state;
    if (input.delegationBudgetReached) {
      throw new SupervisorDecisionError('The run has reached its execution limit. Answer using the available results.');
    }
    verifyDelegation(args, state, input);
    return new Command({ graph: Command.PARENT, goto: 'capability', update: {
      ...(state.runSupervisorState && !isDeepStrictEqual(state.runSupervisorState, input.state)
        ? { runSupervisorState: state.runSupervisorState } : {}),
      runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, state.disclosedCapabilityNames),
      messages: delegationMessages(supervisorControlContext(input), state.messages.slice(messageCount), runtime.toolCallId),
    } });
  }, {
    name: DELEGATE_CAPABILITY_TOOL_NAME, verboseParsingErrors: true,
    schema: selectedWorkSchema,
    description: 'Hand off confirmed work for execution. Copy its item, goal and source from the work confirmation or current work details. Use the confirmed briefing for independent work and prepare the briefing for a plan item.',
  });
}
