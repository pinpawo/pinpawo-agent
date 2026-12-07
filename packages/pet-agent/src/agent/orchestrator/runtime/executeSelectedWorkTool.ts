import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { buildReviewStopMessage } from '../interrupt/reviewStop';
import { delegateCapabilitySchema, type CapabilityExecutionInput } from '../runSupervisor/protocol';
import { identity } from '../runSupervisor/controlContext';
import type { OrchestratorStateType } from '../state';
import { createCapabilityExecutor, type CapabilityExecutionOptions } from '../capabilityExecution';
import { getInvokeOptions, getInvokeRegistry, readThreadId } from './config';
import {
  createCapabilityExecutionMessage, DELEGATE_CAPABILITY_TOOL_NAME, readCapabilityExecutionPairs,
  workerScopeForExecution, type WorkerContinuationContext,
} from '../executionMessages';
import { createCapabilityCatalog } from '../runSupervisor/capabilityCatalog';
import { CapabilityUnavailableError } from './capabilityError';
import { readDelegationHandoff } from './delegationHandoff';
import { getAgentRuntimeContext } from '../../../runtime/context';
import { currentSupervisorTask } from '../runSupervisor/state';
import { reconcileDelegationMessages } from '../../messages';

function workerScopes(
  state: OrchestratorStateType, work: CapabilityExecutionInput, context: WorkerContinuationContext,
) {
  const executions = readCapabilityExecutionPairs(state.messages).flatMap(({ record, metadata }) =>
    record.kind === 'executed' ? [{ record, metadata }] : []);
  const latest = new Map(executions.map(execution => [execution.record.execution.workItemId, execution]));
  const sameContext = (saved: WorkerContinuationContext | undefined) => saved?.threadId === context.threadId
    && saved.workdir === context.workdir && saved.authorizationGeneration === context.authorizationGeneration;
  const sameTask = (metadata: { runId?: unknown; taskId?: unknown }) =>
    metadata.runId === state.runId && metadata.taskId === state.taskId;
  const plan = state.runSupervisorState;
  const adopted = plan.runId === state.runId ? currentSupervisorTask(plan) : null;

  const previous = latest.get(work.workItemId);
  const canContinue = previous && previous.record.execution.capability === work.capability
    && previous.record.execution.delegationId !== work.delegationId
    && sameContext(previous.record.continuationContext)
    && (sameTask(previous.metadata) || (previous.metadata.runId !== state.runId
      && adopted?.id === work.workItemId && adopted.capability === work.capability));
  const previousScope = canContinue ? workerScopeForExecution(previous.record, previous.metadata.runId) : undefined;

  const pending = new Map(plan.plan.filter(item => item.status === 'pending').map(item => [item.id, item.capability]));
  const retiredScopes = executions.flatMap(execution => {
    const { record, metadata } = execution;
    const scope = workerScopeForExecution(record, metadata.runId);
    if (!scope) return [];
    const { workItemId, capability } = record.execution;
    if (workItemId !== work.workItemId && latest.get(workItemId) === execution && sameContext(record.continuationContext)
      && (sameTask(metadata) || pending.get(workItemId) === capability)) return [];
    return [scope];
  });
  return { previousScope, retiredScopes };
}

/** Root executes the work already selected by Supervisor. */
export function createExecuteSelectedWorkTool(options: CapabilityExecutionOptions) {
  const executeCapability = createCapabilityExecutor(options);
  return tool(async (_args, runtime: ToolRuntime<OrchestratorStateType, Record<string, unknown>>) => {
    const state = runtime.state;
    const work = runtime.toolCallId ? readDelegationHandoff(state, runtime.toolCallId) : null;
    if (!work) {
      throw new Error('Capability execution requires a matching Supervisor handoff.');
    }
    const registry = getInvokeRegistry(runtime.config);
    const invokeOptions = getInvokeOptions(runtime.config);
    // The same catalog the Supervisor planned from decides what may execute.
    const catalog = createCapabilityCatalog({ registry, allowedCapabilityNames: invokeOptions.allowedCapabilityNames });
    const input: CapabilityExecutionInput = {
      workItemId: work.item.id,
      ...(work.origin.source === 'independent' ? { independent: true } : {}),
      delegationId: identity('delegation', state.runId, runtime.toolCallId),
      capability: work.item.capability,
      task: work.item.objective,
      briefing: work.briefing,
    };
    const compiledCapability = registry.capabilities.find(({ capability }) => capability.name === input.capability);
    if (!compiledCapability || !catalog.capabilityNames.includes(input.capability)) {
      throw new CapabilityUnavailableError(work.item.id, work.origin, work.goal);
    }
    const threadId = readThreadId(runtime.config);
    const context = threadId ? {
      threadId,
      workdir: getAgentRuntimeContext(runtime.config).workdir ?? null,
      authorizationGeneration: registry.authorizationGeneration,
    } : undefined;
    const { previousScope, retiredScopes } = context
      ? workerScopes(state, input, context) : { previousScope: undefined, retiredScopes: [] };
    const execution = await executeCapability({
      capability: compiledCapability,
      delegation: { id: input.delegationId, runId: state.runId, taskId: state.taskId,
        userRequest: work.goal, task: input.task, briefing: input.briefing },
      history: state.messages,
      previousScope,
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
      ...(execution.privateMessages && context && { continuationContext: context }),
      result: { status: execution.status, delivery: execution.delivery,
        ...(execution.deliverables.length ? { deliverables: execution.deliverables } : {}),
        ...(execution.reviewDecision ? { reviewDecision: execution.reviewDecision } : {}) },
      metadata: { runId: state.runId, taskId: state.taskId, delegationId: input.delegationId,
        sourceCapability: input.capability, runtimeGenerated: true,
        ...(execution.tokenUsage ? { capabilityTokenUsage: execution.tokenUsage } : {}),
        ...(execution.initialInputTokens !== undefined
          ? { capabilityInitialInputTokens: execution.initialInputTokens } : {}) },
    });
    const privateUpdates = reconcileDelegationMessages({
      history: state.messages,
      scope: { lane: `capability:${input.capability}`, runId: state.runId, delegationId: input.delegationId },
      retiredScopes,
      messages: execution.privateMessages ?? [],
    });
    return new Command({ update: {
      runPendingDelegation: null,
      messages: [...privateUpdates, result, ...(execution.reviewDecision ? [buildReviewStopMessage(execution.reviewDecision, {
        runId: state.runId, taskId: state.taskId,
      })] : [])],
      runIterationCount: state.runIterationCount + 1,
      sessionToolAuthorizations: { generation: registry.authorizationGeneration, records: execution.toolAuthorizations },
    } });
  }, {
    name: DELEGATE_CAPABILITY_TOOL_NAME,
    schema: delegateCapabilitySchema, verboseParsingErrors: true,
    description: 'Execute the work selected by Supervisor.',
  });
}
