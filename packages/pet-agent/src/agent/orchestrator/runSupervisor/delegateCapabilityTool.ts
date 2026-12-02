import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { delegateOnceDefinition, type CapabilityExecutionInput } from './protocol';
import { SupervisorDecisionError, identity, type SupervisorControlContext } from './controlContext';
import { acceptanceGoal, currentSupervisorTask, type SupervisorPlanItem } from './state';
import type { OrchestratorStateType } from '../state';
import type { CapabilityExecutionOptions } from '../capabilityExecution';
import { createSupervisorDelegation, type SupervisorDelegationTask } from './delegation';
import { DELEGATE_CAPABILITY_TOOL_NAME } from '../executionMessages';

export const delegateCapabilitySchema = z.object({
  briefing: z.string().refine(text => text.trim().length > 0).describe('Execution instructions for the current plan item only. From the user\'s requirements and the deliveries returned so far, state the work to do, reusable conclusions and necessary constraints; do not copy earlier deliveries in full or expand into later tasks.'),
}).strict();

export type DelegateCapabilityArgs = z.infer<typeof delegateCapabilitySchema>;

/** One executable tool definition, exposed by Supervisor and run by Root ToolNode. */
export function createDelegateCapabilityTool(options: CapabilityExecutionOptions) {
  const delegate = createSupervisorDelegation(options);
  return tool(async (args, runtime: ToolRuntime<OrchestratorStateType>) => {
    const selection = runtime.state.runDelegationTarget;
    if (!selection) throw new SupervisorDecisionError('There is no planned task to execute.');
    if (selection.callId !== runtime.toolCallId) throw new Error('Delegation target does not match the current tool call.');
    const direct = runtime.state.runDirectDelegation?.phase === 'pending';
    const task = buildDelegationTask(selection, args);
    // Resolve the real provider's call with a matching result name. Only the
    // planned route publishes an item id that can be used for plan acceptance.
    const { planItemId: _directItemId, ...independent } = task;
    const { execution, update } = await delegate(runtime, direct ? independent : task,
      direct ? delegateOnceDefinition.name : DELEGATE_CAPABILITY_TOOL_NAME);
    const { status, reviewDecision, deliverables, initialInputTokens } = execution;
    return new Command({ update: { ...update, runDelegationTarget: null,
      ...(direct ? { runDirectDelegation: { phase: 'settled', status, reviewDecision, deliverables, initialInputTokens } } : {}),
    } });
  }, {
    name: DELEGATE_CAPABILITY_TOOL_NAME, schema: delegateCapabilitySchema, verboseParsingErrors: true,
    description: 'Prepare a briefing for the current plan item, referring to relevant existing deliveries, and hand it to the Capability to execute. The runtime determines the task identity and the Capability; after it returns, you continue to judge.',
  });
}

export function buildCapabilityExecutionInput(
  context: Pick<SupervisorControlContext, 'state' | 'runId' | 'allowedCapabilityNames'>,
  args: DelegateCapabilityArgs,
  callId: string,
): CapabilityExecutionInput {
  const target = selectPlannedDelegation(context.state, callId);
  if (!target) throw new SupervisorDecisionError('There is no planned task to execute.');
  const { userRequest: _userRequest, ...task } = buildDelegationTask(target, args);
  if (!context.allowedCapabilityNames.includes(task.capability)) throw new SupervisorDecisionError('Capability is no longer available.');
  return { ...task, delegationId: identity('delegation', context.runId, callId) };
}

export type DelegationTarget = {
  callId: string;
  item: SupervisorPlanItem;
  userRequest: string;
};

/** Resolve a planned item at the Supervisor decision boundary, not in the executor. */
export function selectPlannedDelegation(state: SupervisorControlContext['state'], callId: string): DelegationTarget | null {
  const item = currentSupervisorTask(state);
  return item ? { callId, item, userRequest: acceptanceGoal(state) } : null;
}

function buildDelegationTask(
  { item, userRequest }: DelegationTarget,
  args: DelegateCapabilityArgs,
): SupervisorDelegationTask & { planItemId: string } {
  return {
    planItemId: item.id,
    capability: item.capability,
    task: item.objective,
    briefing: args.briefing,
    userRequest,
  };
}
