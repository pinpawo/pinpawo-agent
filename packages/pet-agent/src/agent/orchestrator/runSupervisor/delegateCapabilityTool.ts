import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import type { CapabilityExecutionInput } from './protocol';
import { SupervisorDecisionError, identity, type SupervisorControlContext } from './controlContext';
import { acceptanceGoal, currentSupervisorTask } from './state';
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
    const plan = runtime.state.runSupervisorState;
    const { update } = await delegate(runtime, buildPlannedDelegation(plan, args), DELEGATE_CAPABILITY_TOOL_NAME);
    return new Command({ update });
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
  const { userRequest: _userRequest, ...task } = buildPlannedDelegation(context.state, args);
  if (!context.allowedCapabilityNames.includes(task.capability)) throw new SupervisorDecisionError('Capability is no longer available.');
  return { ...task, delegationId: identity('delegation', context.runId, callId) };
}

function buildPlannedDelegation(
  state: SupervisorControlContext['state'],
  args: DelegateCapabilityArgs,
): SupervisorDelegationTask & { planItemId: string } {
  const next = currentSupervisorTask(state);
  if (!next) throw new SupervisorDecisionError('There is no planned task to execute.');
  return {
    planItemId: next.id,
    capability: next.capability,
    task: next.objective,
    briefing: args.briefing,
    userRequest: acceptanceGoal(state),
  };
}
