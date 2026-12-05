import { ToolMessage } from '@langchain/core/messages';
import { tool, type StructuredToolInterface, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { executionsForPlanItem } from '../../executionMessages';
import { SupervisorDecisionError, workItemId, type SupervisorControlContext } from '../controlContext';
import { submitWorkSchema, type PlanRevision, type SubmitWorkArgs, type WorkItemInput } from '../protocol';
import { currentSupervisorTask, planGoal, type RunSupervisorState, type SupervisorAgentState } from '../state';

export function createSubmitWorkTool(context: SupervisorControlContext): StructuredToolInterface {
  return tool((args, runtime: ToolRuntime<SupervisorAgentState>) => {
    const confirmation = (payload: unknown) => new ToolMessage({
      name: 'submit_work', tool_call_id: runtime.toolCallId, content: JSON.stringify(payload),
    });
    if (args.source === 'plan') {
      const plan = submitWorkPlan(context, args, runtime.toolCallId, runtime.state.runSupervisorState);
      return new Command({ update: { runSupervisorState: plan, messages: [confirmation({ plan })] } });
    }
    if (!context.allowedCapabilityNames.includes(args.capability)) {
      throw new SupervisorDecisionError('Work selects a capability outside the current catalog.');
    }
    const { capability, objective, briefing } = args;
    const work = { id: workItemId(context.runId, runtime.toolCallId), capability, objective, briefing };
    return new Command({ update: { independentWork: work, messages: [confirmation({
      ...work, goal: context.userRequest, origin: { source: 'independent' },
    })] } });
  }, {
    name: 'submit_work', schema: submitWorkSchema, verboseParsingErrors: true,
    description: 'Prepare work for delegation. Create or revise an ordered plan, or prepare a single independent work item.',
  });
}

export function submitWorkPlan(
  context: SupervisorControlContext,
  args: Extract<SubmitWorkArgs, { source: 'plan' }>,
  callId: string,
  activePlan: RunSupervisorState | null,
): RunSupervisorState {
  if (!args.revision) return submitPlan(context, args, callId, activePlan);
  if (!activePlan || activePlan.runId !== context.runId || !activePlan.plan.length) {
    throw new SupervisorDecisionError('There is no active plan to revise. To create a plan, submit tasks without a revision.');
  }
  return adjustPlan({ ...context, state: activePlan }, { ...args.revision, tasks: args.tasks }, callId);
}

function submitPlan(
  context: SupervisorControlContext,
  args: { tasks: WorkItemInput[] },
  callId: string,
  activePlan: RunSupervisorState | null,
): RunSupervisorState {
  if (args.tasks.some(task => !context.allowedCapabilityNames.includes(task.capability))) {
    throw new SupervisorDecisionError('Plan selects a capability outside the current catalog.');
  }
  if (currentSupervisorTask(activePlan ?? context.state)) {
    throw new SupervisorDecisionError('The saved plan has unfinished work. To change an active plan, submit a revision.');
  }
  return { runId: context.runId, goal: activePlan?.goal ?? context.userRequest, plan: args.tasks.map((task, index) => ({
    ...task, id: workItemId(context.runId, callId, index), status: 'pending',
  })) };
}

function adjustPlan(
  context: SupervisorControlContext,
  args: PlanRevision & { tasks: WorkItemInput[] },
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
