import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { buildReviewStopMessage } from '../interrupt/reviewStop';
import { capabilityWorkRequestSchema, delegateCapabilitySchema, type DelegateCapabilityArgs, type CapabilityExecutionInput, type CapabilityWorkRequest } from './protocol';
import { SupervisorDecisionError, identity } from './controlContext';
import type { OrchestratorStateType } from '../state';
import { createCapabilityExecutor, type CapabilityExecutionOptions } from '../capabilityExecution';
import { getInvokeOptions, getInvokeRegistry } from '../runtime/config';
import { createCapabilityExecutionMessage, DELEGATE_CAPABILITY_TOOL_NAME, readCapabilityExecutionCall } from '../executionMessages';
import { createCapabilityCatalog } from './capabilityCatalog';

/** Execute the selected work. Only Supervisor decides what to select. */
export function createDelegateCapabilityTool(options: CapabilityExecutionOptions) {
  const executeCapability = createCapabilityExecutor(options);
  return tool(async (args, runtime: ToolRuntime<OrchestratorStateType, Record<string, unknown>>) => {
    const state = runtime.state;
    const registry = getInvokeRegistry(runtime.config);
    const invokeOptions = getInvokeOptions(runtime.config);
    // The same catalog the Supervisor planned from decides what may execute.
    const catalog = createCapabilityCatalog({ registry, allowedCapabilityNames: invokeOptions.allowedCapabilityNames });
    const invocation = readCapabilityExecutionCall(state.messages.at(-1));
    if (!invocation || invocation.call.id !== runtime.toolCallId
      || invocation.metadata.runId !== state.runId || invocation.metadata.taskId !== state.taskId) {
      throw new Error('Capability execution has no matching current tool call.');
    }
    const work = capabilityWorkRequestSchema.parse(invocation.metadata.capabilityWork);
    const { userRequest } = work;
    const input = executionInput(work, args, state.runId, runtime.toolCallId);
    const compiledCapability = registry.capabilities.find(({ capability }) => capability.name === input.capability);
    if (!compiledCapability || !catalog.capabilityNames.includes(input.capability)) {
      throw new SupervisorDecisionError('Capability is no longer available.');
    }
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
  }, {
    name: DELEGATE_CAPABILITY_TOOL_NAME, schema: delegateCapabilitySchema, verboseParsingErrors: true,
    description: 'Execute the work selected by Supervisor.',
  });
}

export function executionInput(work: CapabilityWorkRequest, args: DelegateCapabilityArgs,
  runId: string, callId: string): CapabilityExecutionInput {
  const { userRequest: _userRequest, ...item } = work;
  return { ...item, delegationId: identity('delegation', runId, callId), briefing: args.briefing };
}
