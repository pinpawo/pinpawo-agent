import { z } from 'zod';
import { ToolMessage } from '@langchain/core/messages';
import { tool, type StructuredToolInterface, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { DELEGATE_CAPABILITY_TOOL_NAME } from '../../executionMessages';
import { SupervisorDecisionError, workItemId, type SupervisorControlContext } from '../controlContext';
import { submitWorkSchema, workItemInputSchema, type SubmitWorkArgs, type WorkItem } from '../protocol';
import { currentSupervisorTask, type RunSupervisorState, type SupervisorAgentState } from '../state';

export function createSubmitWorkTool(context: SupervisorControlContext, independentOnly = false): StructuredToolInterface {
  const schema = independentOnly ? workItemInputSchema.extend({ source: z.literal('independent') }) : submitWorkSchema;
  return tool((args: SubmitWorkArgs, runtime: ToolRuntime<SupervisorAgentState>) => {
    const confirmation = (payload: WorkItem | { plan: RunSupervisorState }) => new ToolMessage({
      name: 'submit_work', tool_call_id: runtime.toolCallId, artifact: payload,
      content: JSON.stringify({
        ...payload,
        executionStatus: 'not_started',
        guidance: `Work submitted only. Execution will not start until you call ${DELEGATE_CAPABILITY_TOOL_NAME}.`,
      }),
    });
    if (args.source === 'plan') {
      const plan = submitWorkPlan(context, args, runtime.toolCallId, runtime.state.runSupervisorState);
      return new Command({ update: { runSupervisorState: plan, messages: [confirmation({ plan })] } });
    }
    if (!context.allowedCapabilityNames.includes(args.capability)) {
      throw new SupervisorDecisionError('Work selects a capability outside the current catalog.');
    }
    const { capability, objective } = args;
    const work = { id: workItemId(context.runId, runtime.toolCallId), capability, objective };
    return new Command({ update: { independentWork: work, messages: [confirmation(work)] } });
  }, {
    name: 'submit_work', schema, verboseParsingErrors: true,
    description: independentOnly ? 'Select one Capability and submit the independent work requested this turn.'
      : 'Create a new ordered plan or a single independent work item.',
  });
}

export function submitWorkPlan(
  context: SupervisorControlContext,
  args: Extract<SubmitWorkArgs, { source: 'plan' }>,
  callId: string,
  activePlan: RunSupervisorState | null,
): RunSupervisorState {
  if (args.tasks.some(task => !context.allowedCapabilityNames.includes(task.capability))) {
    throw new SupervisorDecisionError('Plan selects a capability outside the current catalog.');
  }
  if (currentSupervisorTask(activePlan ?? context.state)) {
    throw new SupervisorDecisionError('The saved plan has unfinished work. Use adjust_plan to revise an active plan.');
  }
  return { runId: context.runId, goal: activePlan?.goal ?? context.userRequest, plan: args.tasks.map((task, index) => ({
    ...task, id: workItemId(context.runId, callId, index), status: 'pending',
  })) };
}
