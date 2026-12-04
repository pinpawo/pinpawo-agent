import { ToolMessage } from '@langchain/core/messages';
import { tool, type StructuredToolInterface, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { SupervisorDecisionError, workItemId, type SupervisorControlContext } from '../controlContext';
import { submitWorkSchema, type WorkItemInput } from '../protocol';
import { currentSupervisorTask, planGoal, type RunSupervisorState, type SupervisorAgentState } from '../state';

export function createSubmitWorkTool(context: SupervisorControlContext): StructuredToolInterface {
  return tool((args, runtime: ToolRuntime<SupervisorAgentState>) => {
    const confirmation = (payload: unknown) => new ToolMessage({
      name: 'submit_work', tool_call_id: runtime.toolCallId, content: JSON.stringify(payload),
    });
    if (args.source === 'plan') {
      const localPlan = runtime.state.runSupervisorState;
      if (!localPlan && currentSupervisorTask(context.state)) {
        throw new SupervisorDecisionError('An unfinished plan is saved. Leave it available to continue and submit independent work for this request.');
      }
      const state = localPlan ?? { runId: null, goal: null, plan: [] };
      const plan = submitPlan({ ...context, state }, args, runtime.toolCallId);
      return new Command({ update: { runSupervisorState: plan, messages: [confirmation({ plan })] } });
    }
    if (!context.allowedCapabilityNames.includes(args.capability)) {
      throw new SupervisorDecisionError('Work selects a capability outside the current catalog.');
    }
    if (runtime.state.independentWork) {
      throw new SupervisorDecisionError('One independent task is already prepared. Use its confirmed briefing to delegate it.');
    }
    const { capability, objective, briefing } = args;
    const work = { id: workItemId(context.runId, runtime.toolCallId), capability, objective, briefing };
    return new Command({ update: { independentWork: work, messages: [confirmation(work)] } });
  }, {
    name: 'submit_work', schema: submitWorkSchema, verboseParsingErrors: true,
    description: 'At Entry, submit work for the current goal. For source="plan", provide tasks in execution order (capability and objective for each). For source="independent", provide one capability, objective and full briefing. Use the confirmed work item for delegate_capability.',
  });
}

export function submitPlan(
  context: SupervisorControlContext,
  args: { tasks: WorkItemInput[] },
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
