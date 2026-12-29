import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command, getConfig, isGraphBubbleUp, task } from '@langchain/langgraph';
import { evidenceMessages } from '../../messages/evidence';
import { toolkitReviewBindings } from '../subagentDispatch';
import { identity } from '../runSupervisor/controlContext';
import { delegateCapabilitySchema } from '../runSupervisor/protocol';
import { parallelReturn, type CapabilityTask } from './parallelDelegations';
import { createCapabilityExecutor, type CapabilityExecutionOptions } from '../capabilityExecution';
import { getInvokeOptions, getInvokeRegistry, workerOwner } from './config';
import { createCapabilityExecutionMessage, DELEGATE_CAPABILITY_TOOL_NAME } from '../executionMessages';
import { createCapabilityCatalog } from '../runSupervisor/capabilityCatalog';
import { CapabilityUnavailableError } from './capabilityError';
import { capabilityExecutionInput, readDelegationHandoff } from './delegationHandoff';
import { restoreRunError, serializeRunError } from './runTermination';

// LangGraph keeps the task's result across a pause, even if the Host config changes.
const selectWorkerTask = task('selectWorkerTask', async (id: string, capability: string, owner: string, reviewScope: string) => {
  // Host recognizes Worker stream events by the 24-hex task namespace.
  const digest = identity('worker', id, capability, owner).split(':')[1].slice(0, 24);
  return { name: `worker-${digest}`, owner, reviewScope };
});

/** Root executes the work already selected by Supervisor. */
export function createExecuteSelectedWorkTool(options: CapabilityExecutionOptions) {
  const executeCapability = createCapabilityExecutor(options);
  return tool(async (_args, runtime: ToolRuntime<CapabilityTask, Record<string, unknown>>) => {
    const state = runtime.state;
    const work = runtime.toolCallId ? readDelegationHandoff(state, runtime.toolCallId) : null;
    if (!work) {
      throw new Error('Capability execution requires a matching Supervisor handoff.');
    }
    const registry = getInvokeRegistry(runtime.config);
    const invokeOptions = getInvokeOptions(runtime.config);
    // The same catalog the Supervisor planned from decides what may execute.
    const catalog = createCapabilityCatalog({ registry, allowedCapabilityNames: invokeOptions.allowedCapabilityNames });
    const input = capabilityExecutionInput(work, state.runId, state.runIterationCount, runtime.toolCallId);
    const compiledCapability = registry.capabilities.find(({ capability }) => capability.name === input.capability);
    if (!compiledCapability || !catalog.capabilityNames.includes(input.capability)) {
      throw new CapabilityUnavailableError(work.item.id);
    }
    const currentOwner = workerOwner(runtime.config);
    // A rebuilt graph can omit the review middleware altogether, e.g. after
    // switching to full access. Never resume a paused action in that graph.
    const bindings = toolkitReviewBindings(compiledCapability.toolkits, {
      globalReviewPolicy: invokeOptions.globalReviewPolicy,
      modelInputModalities: options.modelInputModalities,
    });
    const reviewScope = identity('review', String(!!invokeOptions.reviewCapabilities?.sessionAuthorization),
      ...bindings.map(({ toolkit, toolName }) => JSON.stringify([toolkit.name, toolName])).sort());
    const selected = await selectWorkerTask(input.workItemId, input.capability, currentOwner, reviewScope);
    if (selected.reviewScope !== reviewScope) {
      throw new Error('Tool review settings changed while the delegation was paused. Start a new run.');
    }
    const { name, owner } = selected;
    // The task keeps its original namespace. Recheck ownership on every resume.
    const evidenceOwner = owner === currentOwner ? owner : undefined;
    let executionError: Error | undefined;
    const outcome = await task(name, async () => {
      const runnableConfig = getConfig();
      try {
        const execution = await executeCapability({
          capability: compiledCapability,
          delegation: { id: input.delegationId, runId: state.runId,
            task: input.task, briefing: input.briefing },
          history: state.messages,
        }, {
          evidenceOwner,
          review: {
            authorizationGeneration: registry.authorizationGeneration,
            rejectedActionKeys: state.runRejectedActionKeys,
            authorizations: state.sessionToolAuthorizations.generation === registry.authorizationGeneration
              ? state.sessionToolAuthorizations.records : [],
            hostCapabilities: invokeOptions.reviewCapabilities, policy: invokeOptions.globalReviewPolicy,
          },
          runnableConfig,
        });
        return { execution };
      } catch (error) {
        if (isGraphBubbleUp(error) || runnableConfig?.signal?.aborted) throw error;
        // The Root node owns terminal cleanup. Raise this failure there.
        executionError = error instanceof Error ? error : new Error(String(error));
        return { failure: serializeRunError(executionError) };
      }
    })();
    if (outcome.failure) throw executionError ?? restoreRunError(outcome.failure);
    const { execution } = outcome;
    // Native Command tool pattern: use the injected call ID for the actual result.
    const result = createCapabilityExecutionMessage({
      callId: runtime.toolCallId,
      execution: input,
      result: { status: execution.status, delivery: execution.delivery,
        ...(execution.deliverables.length ? { deliverables: execution.deliverables } : {}) },
      metadata: { runId: state.runId, delegationId: input.delegationId,
        sourceCapability: input.capability, runtimeGenerated: true,
        ...(execution.tokenUsage ? { capabilityTokenUsage: execution.tokenUsage } : {}),
        ...(execution.initialInputTokens !== undefined
          ? { capabilityInitialInputTokens: execution.initialInputTokens } : {}) },
    });
    const evidence = evidenceOwner ? evidenceMessages(input, evidenceOwner, execution) : [];
    const sessionToolAuthorizations = { generation: registry.authorizationGeneration, records: execution.toolAuthorizations };
    const reviewUpdate = {
      sessionToolAuthorizations,
      ...(execution.rejectedActionKeys.length && { runRejectedActionKeys: execution.rejectedActionKeys }),
    };
    if (state.parallel) return parallelReturn(state, result, runtime.config, reviewUpdate, evidence);
    return new Command({ goto: 'delegationBoundary', update: {
      runPendingDelegation: null,
      messages: [result, ...evidence],
      runIterationCount: state.runIterationCount + 1,
      ...reviewUpdate,
    } });
  }, {
    name: DELEGATE_CAPABILITY_TOOL_NAME,
    schema: delegateCapabilitySchema, verboseParsingErrors: true,
    description: 'Execute the work selected by Supervisor.',
  });
}
