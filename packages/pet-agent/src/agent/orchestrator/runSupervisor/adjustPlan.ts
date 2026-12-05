import { z } from 'zod';
import { executionsForPlanItem } from '../executionMessages';
import { SupervisorDecisionError, workItemId, type SupervisorControlContext } from './controlContext';
import { workItemInputSchema } from './protocol';
import { currentSupervisorTask, planGoal, type RunSupervisorState } from './state';

export const adjustPlanSchema = z.object({
  adjustedGoal: z.string().trim().min(1).max(4_000).optional()
    .describe('An updated acceptance target within the authorized goal, when warranted by execution evidence. Omit to keep the existing target.'),
  reason: z.string().trim().min(1).max(2_000)
    .describe('The execution evidence or new user requirement that justifies the change, and the change needed.'),
  currentTask: z.enum(['keep', 'replace'])
    .describe('"keep" retains the current item, its Capability, and its deliveries while allowing its objective to change. "replace" starts a new item with its own acceptance evidence.'),
  tasks: z.array(workItemInputSchema).min(1).max(24)
    .describe('The remaining items in execution order. With "keep", list the revised current item first. Completed items are retained.'),
}).strict();

export type AdjustPlanArgs = z.infer<typeof adjustPlanSchema>;

export function adjustPlan(
  context: SupervisorControlContext,
  args: AdjustPlanArgs,
  callId: string,
): RunSupervisorState {
  if (args.tasks.some(task => !context.allowedCapabilityNames.includes(task.capability))) {
    throw new SupervisorDecisionError('Plan selects a capability outside the current catalog.');
  }
  const current = currentSupervisorTask(context.state);
  const reuse = args.currentTask === 'keep';
  if (reuse && current && current.capability !== args.tasks[0].capability) {
    throw new SupervisorDecisionError('Continuing a task must keep its capability.');
  }
  const retained = context.state.plan.filter(task => task.status === 'completed' || task.status === 'superseded'
    || (executionsForPlanItem(context, task.id).length > 0 && !(reuse && task.id === current?.id)))
    .map(task => task.status === 'completed' ? task : { ...task, status: 'superseded' as const });
  const adjustedGoal = args.adjustedGoal ?? context.state.adjustedGoal;
  return { runId: context.runId, goal: planGoal(context), ...(adjustedGoal ? { adjustedGoal } : {}), plan: [...retained, ...args.tasks.map((task, index) => ({
    ...task,
    id: reuse && index === 0 && current ? current.id : workItemId(context.runId, callId, index),
    status: 'pending' as const,
  }))] };
}
