import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command, getConfig, isGraphBubbleUp, task } from '@langchain/langgraph';
import { createHash } from 'node:crypto';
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
import { restoreRunError, serializeRunError } from './runTermination';

// LangGraph keeps the task's result across a pause, even if the Host config changes.
const selectWorkerTask = task('selectWorkerTask', async (scope: string) =>
  `worker-${createHash('sha256').update(scope).digest('hex').slice(0, 24)}`);

/** Root executes the work already selected by Supervisor. */
export function createExecuteSelectedWorkTool(
  options: CapabilityExecutionOptions & { persistWorkerHistory?: boolean },
) {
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
    const retainWorkerState = Boolean(options.persistWorkerHistory && readThreadId(runtime.config));
    const execute = (runnableConfig = runtime.config) => executeCapability({
      capability: compiledCapability,
      delegation: { id: input.delegationId, runId: state.runId, taskId: state.taskId,
        userRequest: work.goal, task: input.task, briefing: input.briefing },
      history: state.messages,
      ...(retainWorkerState && { retainWorkerState }),
    }, {
      review: {
        authorizations: state.sessionToolAuthorizations.generation === registry.authorizationGeneration
          ? state.sessionToolAuthorizations.records : [],
        hostCapabilities: invokeOptions.reviewCapabilities, policy: invokeOptions.globalReviewPolicy,
      },
      runnableConfig,
    });
    let execution;
    if (retainWorkerState) {
      const { workdir } = getAgentRuntimeContext(runtime.config);
      const name = await selectWorkerTask(JSON.stringify([
        input.workItemId, input.capability, workdir ?? null, registry.authorizationGeneration,
      ]));
      // The named task gives the private Agent a stable native scope on the parent thread.
      // Only the public execution result leaves this task.
      let executionError: Error | undefined;
      const outcome = await task(name, async () => {
        const config = getConfig();
        try {
          return { execution: await execute(config) };
        } catch (error) {
          if (isGraphBubbleUp(error) || config?.signal?.aborted) throw error;
          // The Root node owns terminal cleanup. Raise this failure there.
          executionError = error instanceof Error ? error : new Error(String(error));
          return { failure: serializeRunError(executionError) };
        }
      })();
      if (outcome.failure) throw executionError ?? restoreRunError(outcome.failure);
      execution = outcome.execution;
    } else {
      execution = await execute();
    }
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
    name: DELEGATE_CAPABILITY_TOOL_NAME,
    schema: delegateCapabilitySchema, verboseParsingErrors: true,
    description: 'Execute the work selected by Supervisor.',
  });
}
