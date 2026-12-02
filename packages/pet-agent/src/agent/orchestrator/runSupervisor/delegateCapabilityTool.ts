import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { createCapabilityExecutor, type CapabilityExecutionOptions } from '../capabilityExecution';
import { createCapabilityExecutionMessage } from '../executionMessages';
import { buildReviewStopMessage } from '../interrupt/reviewStop';
import { getInvokeOptions, getInvokeRegistry } from '../runtime/config';
import type { OrchestratorStateType } from '../state';
import { createCapabilityCatalog } from './capabilityCatalog';
import { identity, SupervisorDecisionError } from './controlContext';
import { delegateCapabilityDefinition } from './protocol';
import { readDelegationRequest } from './delegationRequest';

/** Execute the native call's selected item; plan state is not an input to this tool. */
export function createDelegateCapabilityTool(options: CapabilityExecutionOptions) {
  const execute = createCapabilityExecutor(options);
  return tool(async ({ briefing }, runtime: ToolRuntime<OrchestratorStateType>) => {
    const { state, config, toolCallId } = runtime;
    const { runId, taskId } = state;
    const { call, metadata, request } = readDelegationRequest(state.messages.at(-1));
    if (call.id !== toolCallId || metadata.runId !== runId || metadata.taskId !== taskId) {
      throw new Error('Delegation request does not match this tool call.');
    }
    const { item, planned, userRequest } = request;
    const input = {
      ...(planned ? { planItemId: item.id } : {}),
      capability: item.capability,
      task: item.objective,
      briefing,
    };
    const registry = getInvokeRegistry(config);
    const invokeOptions = getInvokeOptions(config);
    const catalog = createCapabilityCatalog({ registry, allowedCapabilityNames: invokeOptions.allowedCapabilityNames });
    const capability = catalog.capabilityNames.includes(input.capability)
      ? registry.capabilities.find(({ capability }) => capability.name === input.capability) : undefined;
    if (!capability) throw new SupervisorDecisionError('Capability is no longer available.');

    const delegationId = identity('delegation', runId, toolCallId);
    const generation = registry.authorizationGeneration;
    const execution = await execute({
      capability,
      delegation: { id: delegationId, runId, taskId, userRequest, task: input.task, briefing: input.briefing },
      history: state.messages,
    }, {
      review: {
        authorizations: state.sessionToolAuthorizations.generation === generation
          ? state.sessionToolAuthorizations.records : [],
        hostCapabilities: invokeOptions.reviewCapabilities, policy: invokeOptions.globalReviewPolicy,
      },
      runnableConfig: config,
    });
    const receipt = createCapabilityExecutionMessage({
      callId: toolCallId,
      execution: { ...input, delegationId },
      result: { status: execution.status, delivery: execution.delivery,
        ...(execution.deliverables.length ? { deliverables: execution.deliverables } : {}),
        ...(execution.reviewDecision ? { reviewDecision: execution.reviewDecision } : {}) },
      metadata: { runId, taskId, delegationId, sourceCapability: input.capability, runtimeGenerated: true,
        ...(execution.tokenUsage ? { capabilityTokenUsage: execution.tokenUsage } : {}),
        ...(execution.initialInputTokens !== undefined ? { capabilityInitialInputTokens: execution.initialInputTokens } : {}) },
    });
    return new Command({ update: {
      messages: [receipt, ...(execution.reviewDecision ? [buildReviewStopMessage(execution.reviewDecision, { runId, taskId })] : [])],
      runIterationCount: state.runIterationCount + 1,
      sessionToolAuthorizations: { generation, records: execution.toolAuthorizations },
    } });
  }, delegateCapabilityDefinition);
}
