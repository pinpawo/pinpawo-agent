import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { executionsForPlanItem } from '../../executionMessages';
import { SupervisorDecisionError, workItemId, type SupervisorControlContext } from '../controlContext';
import { adjustPlanSchema, type AdjustPlanArgs } from '../protocol';
import { currentSupervisorTask, planGoal, type RunSupervisorState, type SupervisorAgentState } from '../state';

export function createAdjustPlanTool(context: SupervisorControlContext) {
  return tool((args, runtime: ToolRuntime<SupervisorAgentState>) => {
    const plan = adjustPlan(context, args, runtime.toolCallId, runtime.state.runSupervisorState);
    return new Command({ update: {
      runSupervisorState: plan,
      messages: [new ToolMessage({ name: 'adjust_plan', tool_call_id: runtime.toolCallId,
        content: JSON.stringify({ plan }),
      })],
    } });
  }, {
    name: 'adjust_plan', schema: adjustPlanSchema, verboseParsingErrors: true,
    description: 'Revise the remaining work in the active plan when new evidence or a user request changes what needs to be done.',
  });
}

export function adjustPlan(
  context: SupervisorControlContext,
  args: AdjustPlanArgs,
  callId: string,
  activePlan: RunSupervisorState | null,
): RunSupervisorState {
  // Entry's uninitialized plan has no owner. A saved plan must be adopted first.
  if (!activePlan || (activePlan.runId !== null && activePlan.runId !== context.runId)) {
    throw new SupervisorDecisionError('There is no active plan to revise.');
  }
  if (args.tasks.some(task => !context.allowedCapabilityNames.includes(task.capability))) {
    throw new SupervisorDecisionError('Plan selects a capability outside the current catalog.');
  }
  const current = currentSupervisorTask(activePlan);
  const reuse = args.currentTask === 'keep';
  if (reuse && current && current.capability !== args.tasks[0].capability) {
    throw new SupervisorDecisionError('Continuing a task must keep its capability.');
  }
  const retained = activePlan.plan.filter(task => task.status === 'completed' || task.status === 'superseded'
    || (executionsForPlanItem(context, task.id).length > 0 && !(reuse && task.id === current?.id)))
    .map(task => task.status === 'completed' ? task : { ...task, status: 'superseded' as const });
  const adjustedGoal = args.adjustedGoal ?? activePlan.adjustedGoal;
  return { runId: context.runId, goal: planGoal({ state: activePlan, userRequest: context.userRequest }),
    ...(adjustedGoal ? { adjustedGoal } : {}), plan: [...retained, ...args.tasks.map((task, index) => ({
      ...task,
      id: reuse && index === 0 && current ? current.id : workItemId(context.runId, callId, index),
      status: 'pending' as const,
    }))] };
}
