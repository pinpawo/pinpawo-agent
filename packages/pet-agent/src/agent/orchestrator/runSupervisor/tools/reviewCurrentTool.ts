import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { SupervisorDecisionError, type SupervisorControlContext } from '../controlContext';
import { currentSupervisorTask, requirePlanGoal, updateSupervisorTask, type RunSupervisorState, type SupervisorAgentState } from '../state';

export const reviewCurrentSchema = z.object({
  completed: z.boolean().describe('Whether the current item is complete based on the available context.'),
  reason: z.string().trim().min(1).max(2_000).describe('Why the item is complete or what remains to be done.'),
}).strict();

export function createReviewCurrentTool(context: SupervisorControlContext) {
  return tool((args, runtime: ToolRuntime<SupervisorAgentState>) => {
    if (!runtime.state.runSupervisorState) throw new SupervisorDecisionError('There is no task to review.');
    const state = reviewCurrent({ ...context, state: runtime.state.runSupervisorState }, args);
    return new Command({ update: {
      runSupervisorState: state,
      messages: [new ToolMessage({ name: 'review_current', tool_call_id: runtime.toolCallId,
        content: JSON.stringify({ plan: state }),
      })],
    } });
  }, {
    name: 'review_current',
    schema: reviewCurrentSchema,
    verboseParsingErrors: true,
    description: 'Mark the current plan item complete or keep it pending and record why.',
  });
}

export type ReviewCurrentArgs = z.infer<typeof reviewCurrentSchema>;

export function reviewCurrent(
  context: SupervisorControlContext,
  args: ReviewCurrentArgs,
): RunSupervisorState {
  const { state, runId } = context;
  const current = currentSupervisorTask(state);
  if (!current || state.runId !== runId) throw new SupervisorDecisionError('There is no task to review.');
  requirePlanGoal(state);
  return args.completed ? updateSupervisorTask(state, current.id, 'completed') : state;
}
