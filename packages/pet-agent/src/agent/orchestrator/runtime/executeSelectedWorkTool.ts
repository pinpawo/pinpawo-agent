import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import { buildReviewStopMessage } from '../interrupt/reviewStop';
import { delegateCapabilitySchema, type CapabilityExecutionInput } from '../runSupervisor/protocol';
import { identity } from '../runSupervisor/controlContext';
import type { OrchestratorStateType } from '../state';
import { createCapabilityExecutor, type CapabilityExecutionOptions } from '../capabilityExecution';
import { getInvokeOptions, getInvokeRegistry, readThreadId } from './config';
import { createCapabilityExecutionMessage, DELEGATE_CAPABILITY_TOOL_NAME } from '../executionMessages';
import { createCapabilityCatalog } from '../runSupervisor/capabilityCatalog';
import { CapabilityUnavailableError } from './capabilityError';
import { readDelegationHandoff } from './delegationHandoff';
import { getAgentRuntimeContext } from '../../../runtime/context';
import { currentSupervisorTask } from '../runSupervisor/state';
import { readWorkerContinuation, type WorkerContinuation } from '../capabilityExecution/continuation';

type WorkerScope = Omit<WorkerContinuation, 'messages'>;

function previousWorkerMessages(state: OrchestratorStateType, scope: WorkerScope) {
  const previous = state.sessionWorkerContinuations.find(entry => entry.workItemId === scope.workItemId);
  if (!previous || previous.threadId !== scope.threadId || previous.capability !== scope.capability
    || previous.workdir !== scope.workdir || previous.authorizationGeneration !== scope.authorizationGeneration
    || previous.delegationId === scope.delegationId) return;

  if (previous.runId === scope.runId) {
    if (previous.taskId !== scope.taskId) return;
  } else {
    // Entry continue must have adopted the same pending Plan item into this run.
    const plan = state.runSupervisorState;
    const pending = plan.runId === scope.runId ? currentSupervisorTask(plan) : null;
    if (pending?.id !== scope.workItemId || pending.capability !== scope.capability) return;
  }
  return readWorkerContinuation(previous.messages);
}

function settleWorkerContinuations(
  state: OrchestratorStateType, scope: WorkerScope, messages: WorkerContinuation['messages'] | undefined,
) {
  const pendingPlanIds = new Set(state.runSupervisorState.plan.filter(item => item.status === 'pending').map(item => item.id));
  const retained = state.sessionWorkerContinuations.filter(entry =>
    entry.workItemId !== scope.workItemId && entry.threadId === scope.threadId
    && entry.workdir === scope.workdir && entry.authorizationGeneration === scope.authorizationGeneration
    && ((entry.runId === scope.runId && entry.taskId === scope.taskId) || pendingPlanIds.has(entry.workItemId)));
  if (messages) {
    retained.push({ ...scope, messages });
    return retained;
  }
  if (retained.length !== state.sessionWorkerContinuations.length) return retained;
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
    const scope = threadId ? {
      threadId, workItemId: input.workItemId, capability: input.capability,
      runId: state.runId, taskId: state.taskId, delegationId: input.delegationId,
      workdir: getAgentRuntimeContext(runtime.config).workdir ?? null,
      authorizationGeneration: registry.authorizationGeneration,
    } : undefined;
    const execution = await executeCapability({
      capability: compiledCapability,
      delegation: { id: input.delegationId, runId: state.runId, taskId: state.taskId,
        userRequest: work.goal, task: input.task, briefing: input.briefing },
      history: state.messages,
      previousMessages: scope && previousWorkerMessages(state, scope),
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
    const sessionWorkerContinuations = scope && settleWorkerContinuations(state, scope, execution.continuationMessages);
    return new Command({ update: {
      runPendingDelegation: null,
      ...(sessionWorkerContinuations && { sessionWorkerContinuations }),
      messages: [result, ...(execution.reviewDecision ? [buildReviewStopMessage(execution.reviewDecision, {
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
