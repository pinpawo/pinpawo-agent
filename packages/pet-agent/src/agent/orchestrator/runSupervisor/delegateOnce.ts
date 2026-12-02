import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import type { OrchestratorStateType } from '../state';
import type { CapabilityExecutionOptions } from '../capabilityExecution';
import { createSupervisorDelegation } from './delegation';
import { delegateOnceDefinition } from './protocol';

/** Root ToolNode executes the handoff with the same Supervisor operation used for a planned item. */
export function createDelegateOnceExecutionTool(options: CapabilityExecutionOptions) {
  const delegate = createSupervisorDelegation(options);
  return tool(async (args, runtime: ToolRuntime<OrchestratorStateType>) => {
    const { state } = runtime;
    if (state.runDirectDelegation?.phase !== 'pending' || !state.runUserRequest) {
      throw new Error('Direct delegation requires a current request from Entry.');
    }
    const { execution, update } = await delegate(runtime, {
      capability: args.capability, task: args.objective, briefing: args.briefing,
      userRequest: state.runUserRequest,
    }, delegateOnceDefinition.name);
    const { status, reviewDecision, deliverables, initialInputTokens } = execution;
    return new Command({ update: { ...update,
      runDirectDelegation: { phase: 'settled', status, reviewDecision, deliverables, initialInputTokens },
    } });
  }, delegateOnceDefinition);
}
