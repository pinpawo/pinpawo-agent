import { ToolMessage } from '@langchain/core/messages';
import { tool, type StructuredToolInterface, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { executionsForPlanItem } from '../../executionMessages';
import { SupervisorDecisionError, workItemId, type SupervisorControlContext } from '../controlContext';
import { submitWorkSchema, workItemInputSchema, type WorkItemInput } from '../protocol';
import { currentSupervisorTask, planGoal, type RunSupervisorState, type SupervisorAgentState } from '../state';

export function createSubmitWorkTool(context: SupervisorControlContext): StructuredToolInterface {
  return tool((args, runtime: ToolRuntime<SupervisorAgentState>) => {
    const confirmation = (payload: unknown) => new ToolMessage({
      name: 'submit_work', tool_call_id: runtime.toolCallId, content: JSON.stringify(payload),
    });
    if (args.source === 'plan') {
      const plan = submitPlan(context, args, runtime.toolCallId, runtime.state.runSupervisorState);
      return new Command({ update: { runSupervisorState: plan, messages: [confirmation({ plan })] } });
    }
    if (!context.allowedCapabilityNames.includes(args.capability)) {
      throw new SupervisorDecisionError('Work selects a capability outside the current catalog.');
    }
    const { capability, objective, briefing } = args;
    const work = { id: workItemId(context.runId, runtime.toolCallId), capability, objective, briefing };
    return new Command({ update: { independentWork: work, messages: [confirmation(work)] } });
  }, {
    name: 'submit_work', schema: submitWorkSchema, verboseParsingErrors: true,
    description: 'Prepare an ordered plan or a single independent work item for the current goal.',
  });
}

export function submitPlan(
  context: SupervisorControlContext,
  args: { tasks: WorkItemInput[] },
  callId: string,
  activePlan: RunSupervisorState | null = context.state,
): RunSupervisorState {
  if (args.tasks.some(task => !context.allowedCapabilityNames.includes(task.capability))) {
    throw new SupervisorDecisionError('Plan selects a capability outside the current catalog.');
  }
  if (currentSupervisorTask(activePlan ?? context.state)) {
    throw new SupervisorDecisionError('The saved plan has unfinished work. To change an active plan, use adjust_plan.');
  }
  return { runId: context.runId, goal: activePlan?.goal ?? context.userRequest, plan: args.tasks.map((task, index) => ({
    ...task, id: workItemId(context.runId, callId, index), status: 'pending',
  })) };
}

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
