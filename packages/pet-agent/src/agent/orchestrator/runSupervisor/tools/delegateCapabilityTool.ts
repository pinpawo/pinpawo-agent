import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { isDeepStrictEqual } from 'node:util';
import { DELEGATE_CAPABILITY_TOOL_NAME } from '../../executionMessages';
import { mergeCapabilityDisclosure } from '../capabilityDisclosure';
import { SupervisorDecisionError, type SupervisorControlContext } from '../controlContext';
import { supervisorControlContext } from '../input';
import { delegateCapabilitySchema, type DelegateCapabilityArgs, type PendingDelegation } from '../protocol';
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

function verifyDelegation(args: DelegateCapabilityArgs, state: SupervisorAgentState, input: RunSupervisorInput, toolCallId: string): PendingDelegation {
  const independent = state.independentWork;
  const plan = state.runSupervisorState?.runId === input.runId ? state.runSupervisorState : null;
  const item = independent ?? (plan && currentSupervisorTask(plan));
  if (!item) throw new SupervisorDecisionError(plan ? 'There is no planned task to execute.' : 'Submit work before delegating it.');
  if (args.item.id !== item.id || args.item.capability !== item.capability || args.item.objective !== item.objective) {
    throw new SupervisorDecisionError('Use the confirmed work item ID, capability and objective.');
  }
  if (independent && args.briefing !== independent.briefing) {
    throw new SupervisorDecisionError('Use the exact briefing returned by submit_work.');
  }
  return {
    runId: input.runId, taskId: input.taskId, toolCallId,
    goal: !independent && plan ? acceptanceGoal(plan) : input.userRequest,
    origin: { source: independent ? 'independent' : 'plan' },
  };
}

type DelegationRuntime = ToolRuntime<SupervisorAgentState & { messages: BaseMessage[] }>;

/** Forward the original call once its work has been verified against Supervisor state. */
export function createDelegateCapabilityTool(input: RunSupervisorInput, messageCount: number) {
  return tool((args, runtime: DelegationRuntime) => {
    const state = runtime.state;
    if (input.delegationBudgetReached) {
      throw new SupervisorDecisionError('The run has reached its execution limit. Answer using the available results.');
    }
    const runPendingDelegation = verifyDelegation(args, state, input, runtime.toolCallId);
    return new Command({ graph: Command.PARENT, goto: 'capability', update: {
      runPendingDelegation,
      ...(state.runSupervisorState && !isDeepStrictEqual(state.runSupervisorState, input.state)
        ? { runSupervisorState: state.runSupervisorState } : {}),
      runCapabilityDisclosure: mergeCapabilityDisclosure(input.capabilityDisclosure, state.disclosedCapabilityNames),
      messages: delegationMessages(supervisorControlContext(input), state.messages.slice(messageCount), runtime.toolCallId),
    } });
  }, {
    name: DELEGATE_CAPABILITY_TOOL_NAME, verboseParsingErrors: true,
    schema: delegateCapabilitySchema,
    description: 'Hand off confirmed work for execution. Copy its item from the work confirmation or current work details. Use the confirmed briefing for independent work and prepare the briefing for a plan item.',
  });
}
