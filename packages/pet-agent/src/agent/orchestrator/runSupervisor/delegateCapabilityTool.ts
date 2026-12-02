import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { buildReviewStopMessage } from '../interrupt/reviewStop';
import { z } from 'zod';
import type { CapabilityExecutionInput } from './protocol';
import { SupervisorDecisionError, identity, type SupervisorControlContext } from './controlContext';
import { acceptanceGoal, currentSupervisorTask } from './state';
import type { OrchestratorStateType } from '../state';
import { createCapabilityExecutor, type CapabilityExecutionOptions } from '../capabilityExecution';
import { getInvokeOptions, getInvokeRegistry } from '../runtime/config';
import { createCapabilityExecutionMessage, DELEGATE_CAPABILITY_TOOL_NAME, DELEGATE_ONCE_TOOL_NAME } from '../executionMessages';
import { MAX_OBJECTIVE_CHARS, supervisorTaskSchema } from './protocol';
import { createCapabilityCatalog } from './capabilityCatalog';

export const delegateCapabilitySchema = z.object({
  briefing: z.string().refine(text => text.trim().length > 0).describe('Execution instructions for the current plan item only. From the user\'s requirements and the deliveries returned so far, state the work to do, reusable conclusions and necessary constraints; do not copy earlier deliveries in full or expand into later tasks.'),
}).strict();

export type DelegateCapabilityArgs = z.infer<typeof delegateCapabilitySchema>;

/** One executable tool definition, exposed by Supervisor and run by Root ToolNode. */
export function createDelegateCapabilityTool(options: CapabilityExecutionOptions, execute = createDelegationExecutor(options)) {
  return tool((args, runtime: ToolRuntime<OrchestratorStateType, Record<string, unknown>>) =>
    execute(runtime, DELEGATE_CAPABILITY_TOOL_NAME, (capabilityNames) => ({
      input: buildCapabilityExecutionInput({
        state: runtime.state.runSupervisorState, runId: runtime.state.runId, allowedCapabilityNames: capabilityNames,
      }, args, runtime.toolCallId),
      userRequest: acceptanceGoal(runtime.state.runSupervisorState),
    })), {
    name: DELEGATE_CAPABILITY_TOOL_NAME, schema: delegateCapabilitySchema, verboseParsingErrors: true,
    description: 'Prepare a briefing for the current plan item, referring to relevant existing deliveries, and hand it to the Capability to execute. The runtime determines the task identity and the Capability; after it returns, you continue to judge.',
  });
}

export const delegateOnceSchema = supervisorTaskSchema.extend({
  objective: z.string().trim().min(1).max(MAX_OBJECTIVE_CHARS)
    .describe('What this single execution should verify or deliver for the latest request.'),
  briefing: z.string().trim().min(1)
    .describe('Instructions, relevant evidence and constraints for this execution.'),
});

export const delegateOnceToolDefinition = {
  name: DELEGATE_ONCE_TOOL_NAME,
  schema: delegateOnceSchema,
  description: 'Carry out one self-contained check or action for the latest user request. Provide the capability, objective and briefing. Its result comes back for a direct reply; work that needs a managed plan uses plan_request.',
};

export function createDelegateOnceExecutionTool(execute: ReturnType<typeof createDelegationExecutor>) {
  return tool((args, runtime: ToolRuntime<OrchestratorStateType, Record<string, unknown>>) =>
    execute(runtime, DELEGATE_ONCE_TOOL_NAME, () => ({
      input: {
        delegationId: identity('delegation', runtime.state.runId, runtime.toolCallId),
        capability: args.capability, task: args.objective, briefing: args.briefing,
      },
      userRequest: runtime.state.runUserRequest ?? args.objective,
    })), delegateOnceToolDefinition);
}

export function createDelegationExecutor(options: CapabilityExecutionOptions) {
  const executeCapability = createCapabilityExecutor(options);
  return async (
    runtime: ToolRuntime<OrchestratorStateType, Record<string, unknown>>,
    toolName: typeof DELEGATE_CAPABILITY_TOOL_NAME | typeof DELEGATE_ONCE_TOOL_NAME,
    resolve: (capabilityNames: readonly string[]) => { input: CapabilityExecutionInput; userRequest: string },
  ) => {
    const state = runtime.state;
    const registry = getInvokeRegistry(runtime.config);
    const invokeOptions = getInvokeOptions(runtime.config);
    const catalog = createCapabilityCatalog({ registry, allowedCapabilityNames: invokeOptions.allowedCapabilityNames });
    const { input, userRequest } = resolve(catalog.capabilityNames);
    if (!catalog.capabilityNames.includes(input.capability)) {
      throw new SupervisorDecisionError('Capability is no longer available.');
    }
    const compiledCapability = registry.capabilities.find(({ capability }) => capability.name === input.capability)!;
    const execution = await executeCapability({
      capability: compiledCapability,
      delegation: { id: input.delegationId, runId: state.runId, taskId: state.taskId,
        userRequest, task: input.task, briefing: input.briefing },
      history: state.messages,
    }, {
      review: {
        authorizations: state.sessionToolAuthorizations.generation === registry.authorizationGeneration
          ? state.sessionToolAuthorizations.records : [],
        hostCapabilities: invokeOptions.reviewCapabilities, policy: invokeOptions.globalReviewPolicy,
      },
      runnableConfig: runtime.config,
    });
    // Native Command tool pattern: use the injected call ID for the actual result.
    const result = createCapabilityExecutionMessage({
      callId: runtime.toolCallId,
      toolName,
      execution: input,
      result: { status: execution.status, delivery: execution.delivery,
        ...(execution.deliverables.length ? { deliverables: execution.deliverables } : {}),
        ...(execution.reviewDecision ? { reviewDecision: execution.reviewDecision } : {}) },
      metadata: { runId: state.runId, taskId: state.taskId, delegationId: input.delegationId,
        sourceCapability: input.capability, runtimeGenerated: true,
        ...(execution.tokenUsage ? { capabilityTokenUsage: execution.tokenUsage } : {}),
        ...(execution.initialInputTokens !== undefined
          ? { capabilityInitialInputTokens: execution.initialInputTokens } : {}) },
    });
    return new Command({ update: {
      messages: [result, ...(execution.reviewDecision ? [buildReviewStopMessage(execution.reviewDecision, {
        runId: state.runId, taskId: state.taskId,
      })] : [])],
      runIterationCount: state.runIterationCount + 1,
      sessionToolAuthorizations: { generation: registry.authorizationGeneration, records: execution.toolAuthorizations },
    } });
  };
}

export function buildCapabilityExecutionInput(
  context: Pick<SupervisorControlContext, 'state' | 'runId' | 'allowedCapabilityNames'>,
  args: DelegateCapabilityArgs,
  callId: string,
): CapabilityExecutionInput & { planItemId: string } {
  const state = context.state;
  const next = currentSupervisorTask(state);
  if (!next) throw new SupervisorDecisionError('There is no planned task to execute.');
  if (!context.allowedCapabilityNames.includes(next.capability)) throw new SupervisorDecisionError('Capability is no longer available.');
  return {
    planItemId: next.id,
    delegationId: identity('delegation', context.runId, callId),
    capability: next.capability,
    task: next.objective,
    briefing: args.briefing,
  };
}
