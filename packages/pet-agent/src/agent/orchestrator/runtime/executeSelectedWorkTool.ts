import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { isDeepStrictEqual } from 'node:util';
import { buildReviewStopMessage } from '../interrupt/reviewStop';
import { delegateCapabilitySchema, selectedWorkSchema, type CapabilityExecutionInput } from '../runSupervisor/protocol';
import { identity } from '../runSupervisor/controlContext';
import type { OrchestratorStateType } from '../state';
import { createCapabilityExecutor, type CapabilityExecutionOptions } from '../capabilityExecution';
import { getInvokeOptions, getInvokeRegistry } from './config';
import { createCapabilityExecutionMessage, DELEGATE_CAPABILITY_TOOL_NAME } from '../executionMessages';
import { createCapabilityCatalog } from '../runSupervisor/capabilityCatalog';
import { CapabilityUnavailableError } from './capabilityError';
import { readDelegationHandoff } from './delegationHandoff';

/** Root executes the work already selected by Supervisor. */
export function createExecuteSelectedWorkTool(options: CapabilityExecutionOptions) {
  const executeCapability = createCapabilityExecutor(options);
  return tool(async (args, runtime: ToolRuntime<OrchestratorStateType, Record<string, unknown>>) => {
    const state = runtime.state;
    const work = runtime.toolCallId ? readDelegationHandoff(state, runtime.toolCallId) : null;
    if (!work || !isDeepStrictEqual(args, 'goal' in args ? work : { item: work.item, briefing: work.briefing })) {
      throw new Error('Capability execution requires a matching Supervisor handoff.');
    }
    const registry = getInvokeRegistry(runtime.config);
    const invokeOptions = getInvokeOptions(runtime.config);
    // The same catalog the Supervisor planned from decides what may execute.
    const catalog = createCapabilityCatalog({ registry, allowedCapabilityNames: invokeOptions.allowedCapabilityNames });
    const input: CapabilityExecutionInput = {
      workItemId: args.item.id,
      ...(work.origin.source === 'independent' ? { independent: true } : {}),
      delegationId: identity('delegation', state.runId, runtime.toolCallId),
      capability: args.item.capability,
      task: args.item.objective,
      briefing: args.briefing,
    };
    const compiledCapability = registry.capabilities.find(({ capability }) => capability.name === input.capability);
    if (!compiledCapability || !catalog.capabilityNames.includes(input.capability)) {
      throw new CapabilityUnavailableError(args.item.id, work.origin, work.goal);
    }
    const execution = await executeCapability({
      capability: compiledCapability,
      delegation: { id: input.delegationId, runId: state.runId, taskId: state.taskId,
        userRequest: work.goal, task: input.task, briefing: input.briefing },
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
      goal: work.goal,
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
      runPendingDelegation: null,
      messages: [result, ...(execution.reviewDecision ? [buildReviewStopMessage(execution.reviewDecision, {
        runId: state.runId, taskId: state.taskId,
      })] : [])],
      runIterationCount: state.runIterationCount + 1,
      sessionToolAuthorizations: { generation: registry.authorizationGeneration, records: execution.toolAuthorizations },
    } });
  }, {
    name: DELEGATE_CAPABILITY_TOOL_NAME, schema: delegateCapabilitySchema.or(selectedWorkSchema), verboseParsingErrors: true,
    description: 'Execute the work selected by Supervisor.',
  });
}
