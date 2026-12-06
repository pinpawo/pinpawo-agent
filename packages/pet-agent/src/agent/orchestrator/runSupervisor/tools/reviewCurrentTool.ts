import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { SupervisorDecisionError, type SupervisorControlContext } from '../controlContext';
import { currentSupervisorTask, requirePlanGoal, updateSupervisorTask, type RunSupervisorState, type SupervisorAgentState } from '../state';
import { currentCapabilityReceipt, executionsForPlanItem, type CapabilityExecutionResultRecord } from '../../executionMessages';

export const reviewCurrentSchema = z.object({
  completed: z.boolean().describe('True if the delegation result reports that the current item is complete. False if it explicitly reports that the item was not delivered or could not be completed.'),
  reason: z.string().trim().min(1).max(2_000).describe('What the result delivered or what remains to complete the item.'),
}).strict();

export function createReviewCurrentTool(context: SupervisorControlContext) {
  const receipt = currentCapabilityReceipt(context.messages, context.runId, context.taskId);
  return tool((args, runtime: ToolRuntime<SupervisorAgentState>) => {
    const confirmation = (result: unknown) => new ToolMessage({
      name: 'review_current', tool_call_id: runtime.toolCallId, content: JSON.stringify(result),
    });
    if (receipt?.source === 'independent') {
      if (receipt.record.kind !== 'executed') throw new SupervisorDecisionError('The independent item was not started. There is no execution result to review.');
      const { independentWork, independentResultAccepted } = runtime.state;
      if (independentResultAccepted) throw new SupervisorDecisionError('This independent item is already complete.');
      const { workItemId: id, capability, task: objective } = receipt.record.execution;
      const item = { id, capability, objective };
      const replacement = independentWork && independentWork.id !== id ? independentWork : null;
      if (args.completed) requireReturnedDelivery(receipt.record.result);
      else if (replacement) throw new SupervisorDecisionError('A different independent item is already pending. Review cannot replace it.');
      return new Command({ update: {
        independentResultAccepted: args.completed,
        independentWork: args.completed ? replacement : item,
        messages: [confirmation({ item, ...args })],
      } });
    }
    if (!runtime.state.runSupervisorState) throw new SupervisorDecisionError('There is no task to review.');
    const state = reviewCurrent({ ...context, state: runtime.state.runSupervisorState }, args, receipt);
    return new Command({ update: {
      runSupervisorState: state,
      messages: [confirmation({ plan: state })],
    } });
  }, {
    name: 'review_current',
    schema: reviewCurrentSchema,
    verboseParsingErrors: true,
    description: 'Review the result for its work item against the requested outcome. Completing a plan item advances the plan. Keep an unfinished item pending to delegate it again.',
  });
}

export type ReviewCurrentArgs = z.infer<typeof reviewCurrentSchema>;

function requireReturnedDelivery(result: CapabilityExecutionResultRecord | undefined) {
  if (result?.status !== 'returned' || !result.delivery) {
    throw new SupervisorDecisionError('Accepting a work item requires its returned delivery.');
  }
}

export function reviewCurrent(
  context: SupervisorControlContext,
  args: ReviewCurrentArgs,
  receipt?: ReturnType<typeof currentCapabilityReceipt>,
): RunSupervisorState {
  const current = currentSupervisorTask(context.state);
  if (!current) throw new SupervisorDecisionError('There is no task to review.');
  if (receipt && (receipt.source !== 'plan' || receipt.workItemId !== current.id
    || (receipt.record.kind === 'executed' && receipt.record.execution.capability !== current.capability))) {
    throw new SupervisorDecisionError('The latest delegation result does not belong to the current plan item.');
  }
  // Review only advances progress; the plan's goal is carried, never re-derived.
  let state: SupervisorControlContext['state'] = { ...context.state, runId: context.runId,
    goal: requirePlanGoal(context.state), plan: [...context.state.plan] };
  if (args.completed) {
    const previous = receipt ? undefined : executionsForPlanItem(context, current.id).at(-1);
    requireReturnedDelivery(receipt?.record.kind === 'executed' ? receipt.record.result
      : previous?.execution.capability === current.capability ? previous.result : undefined);
    state = updateSupervisorTask(state, current.id, 'completed');
  }
  return state;
}
