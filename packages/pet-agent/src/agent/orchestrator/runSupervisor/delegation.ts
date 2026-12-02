import type { BaseMessage } from '@langchain/core/messages';
import type { ToolRuntime } from '@langchain/core/tools';
import { createCapabilityExecutor, type CapabilityExecutionOptions } from '../capabilityExecution';
import { createCapabilityExecutionMessage } from '../executionMessages';
import { buildReviewStopMessage } from '../interrupt/reviewStop';
import { withPlannedReviewStopOutput } from '../replyDeliverables';
import { getInvokeOptions, getInvokeRegistry } from '../runtime/config';
import type { OrchestratorStateType } from '../state';
import { createCapabilityCatalog } from './capabilityCatalog';
import { identity, SupervisorDecisionError } from './controlContext';
import type { CapabilityExecutionInput } from './protocol';

export type SupervisorDelegationTask = Omit<CapabilityExecutionInput, 'delegationId' | 'planItemId'>
  & { userRequest: string; planItemId?: string };

type DelegationRuntime = Pick<ToolRuntime<OrchestratorStateType>, 'state' | 'config' | 'toolCallId'>;

/** Execute and settle one Supervisor delegation. A plan item is provenance, not a prerequisite. */
export function createSupervisorDelegation(options: CapabilityExecutionOptions) {
  const execute = createCapabilityExecutor(options);
  return async (runtime: DelegationRuntime, task: SupervisorDelegationTask, toolName: string) => {
    const { state, config, toolCallId } = runtime;
    const { userRequest, ...input } = task;
    const { runId, taskId } = state;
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
      toolName,
      callId: toolCallId,
      execution: { ...input, delegationId },
      result: { status: execution.status, delivery: execution.delivery,
        ...(execution.deliverables.length ? { deliverables: execution.deliverables } : {}),
        ...(execution.reviewDecision ? { reviewDecision: execution.reviewDecision } : {}) },
      metadata: { runId, taskId, delegationId, sourceCapability: input.capability, runtimeGenerated: true,
        ...(execution.tokenUsage ? { capabilityTokenUsage: execution.tokenUsage } : {}),
        ...(execution.initialInputTokens !== undefined ? { capabilityInitialInputTokens: execution.initialInputTokens } : {}) },
    });
    const messages: BaseMessage[] = [receipt];
    if (execution.reviewDecision) {
      const stop = buildReviewStopMessage(execution.reviewDecision, { runId, taskId });
      messages.push(input.planItemId ? withPlannedReviewStopOutput(stop, state.messages, runId) : stop);
    }
    return { execution, update: {
      messages,
      runIterationCount: state.runIterationCount + 1,
      sessionToolAuthorizations: { generation, records: execution.toolAuthorizations },
    } };
  };
}
