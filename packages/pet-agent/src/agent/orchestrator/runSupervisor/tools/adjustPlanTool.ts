import { ToolMessage } from '@langchain/core/messages';
import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { adjustPlan, adjustPlanSchema } from './submitWorkTool';
import { SupervisorDecisionError, type SupervisorControlContext } from '../controlContext';
import type { SupervisorAgentState } from '../state';

export function createAdjustPlanTool(context: SupervisorControlContext) {
  return tool((args, runtime: ToolRuntime<SupervisorAgentState>) => {
    if (!runtime.state.runSupervisorState) throw new SupervisorDecisionError('There is no active plan to adjust.');
    const state = adjustPlan({ ...context, state: runtime.state.runSupervisorState }, args, runtime.toolCallId);
    return new Command({ update: {
      runSupervisorState: state,
      messages: [new ToolMessage({ name: 'adjust_plan', tool_call_id: runtime.toolCallId,
        content: JSON.stringify({ plan: state }),
      })],
    } });
  }, {
    name: 'adjust_plan',
    schema: adjustPlanSchema,
    verboseParsingErrors: true,
    description: 'Revise the remaining work in the active plan.',
  });
}
