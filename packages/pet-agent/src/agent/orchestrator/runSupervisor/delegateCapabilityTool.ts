import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { delegateCapabilityDefinition, DELEGATE_CAPABILITY_TOOL_NAME, type DelegateCapabilityArgs } from './protocol';
import { SupervisorDecisionError } from './controlContext';
import type { DelegationTarget } from './workQueue';
import type { OrchestratorStateType } from '../state';
import type { CapabilityExecutionOptions } from '../capabilityExecution';
import { createSupervisorDelegation, type SupervisorDelegationTask } from './delegation';

/** The only executable Capability tool. It receives a selected item, not a queue. */
export function createDelegateCapabilityTool(options: CapabilityExecutionOptions) {
  const delegate = createSupervisorDelegation(options);
  return tool(async (args, runtime: ToolRuntime<OrchestratorStateType>) => {
    const selection = runtime.state.runDelegationTarget;
    if (!selection) throw new SupervisorDecisionError('There is no planned task to execute.');
    if (selection.callId !== runtime.toolCallId) throw new Error('Delegation target does not match the current tool call.');
    const { update } = await delegate(runtime, buildDelegationTask(selection, args), DELEGATE_CAPABILITY_TOOL_NAME);
    return new Command({ update: { ...update, runDelegationTarget: null } });
  }, delegateCapabilityDefinition);
}

export function buildDelegationTask(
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
