import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { workItemInputSchema } from '../protocol';
import { SupervisorDecisionError, workItemId, type SupervisorControlContext } from '../controlContext';
import { currentSupervisorTask, planGoal, type RunSupervisorState, type SupervisorAgentState } from '../state';

export const submitPlanSchema = z.object({
  tasks: z.array(workItemInputSchema).min(1).max(24),
}).strict();

export function createSubmitPlanTool(context: SupervisorControlContext) {
  return tool((args, runtime: ToolRuntime<SupervisorAgentState>) => {
    const state = submitPlan({ ...context, state: runtime.state.runSupervisorState }, args, runtime.toolCallId);
    return new Command({ update: {
      runSupervisorState: state,
      independentWork: null,
      messages: [new ToolMessage({ name: 'submit_plan', tool_call_id: runtime.toolCallId,
        content: JSON.stringify({ plan: state }),
      })],
    } });
  }, {
    name: 'submit_plan',
    schema: submitPlanSchema,
    verboseParsingErrors: true,
    description: 'At Entry, create an ordered plan for work that needs tracked progress and acceptance. The returned plan identifies the first pending item when you are ready to delegate.',
  });
}

export type SubmitPlanArgs = z.infer<typeof submitPlanSchema>;

export function submitPlan(
  context: SupervisorControlContext,
  args: SubmitPlanArgs,
  callId: string,
): RunSupervisorState {
  if (args.tasks.some(task => !context.allowedCapabilityNames.includes(task.capability))) {
    throw new SupervisorDecisionError('Plan selects a capability outside the current catalog.');
  }
  if (currentSupervisorTask(context.state)) {
    throw new SupervisorDecisionError('The plan still has unfinished work; use adjust_plan to change it.');
  }
  return { runId: context.runId, goal: planGoal(context), plan: args.tasks.map((task, index) => ({
    ...task, id: workItemId(context.runId, callId, index), status: 'pending',
  })) };
}
