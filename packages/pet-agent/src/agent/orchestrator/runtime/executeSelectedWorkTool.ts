import { tool, type ToolRuntime } from '@langchain/core/tools';
import { Command } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { buildReviewStopMessage } from '../interrupt/reviewStop';
import { delegateCapabilitySchema, type CapabilityExecutionInput } from '../runSupervisor/protocol';
import { identity } from '../runSupervisor/controlContext';
import type { OrchestratorStateType } from '../state';
import { createCapabilityExecutor, type CapabilityExecutionOptions } from '../capabilityExecution';
import { getInvokeOptions, getInvokeRegistry, readThreadId } from './config';
import { createCapabilityExecutionMessage, DELEGATE_CAPABILITY_TOOL_NAME, readCapabilityExecutionPairs } from '../executionMessages';
import { createCapabilityCatalog } from '../runSupervisor/capabilityCatalog';
import { CapabilityUnavailableError } from './capabilityError';
import { readDelegationHandoff } from './delegationHandoff';
import { getAgentRuntimeContext } from '../../../runtime/context';
import { currentSupervisorTask } from '../runSupervisor/state';
import { readCapabilityContinuation, type ContinuationIdentity } from '../capabilityExecution/continuation';

async function loadContinuation(
  checkpoint: BaseCheckpointSaver, threadId: string, state: OrchestratorStateType,
  identity: ContinuationIdentity, signal: AbortSignal | undefined,
) {
  const plan = state.runSupervisorState;
  const adoptedItem = plan.runId === state.runId ? currentSupervisorTask(plan) : null;
  const continuingAdoptedItem = adoptedItem?.id === identity.workItemId
    && adoptedItem.capability === identity.capability;
  const previous = readCapabilityExecutionPairs(state.messages).reverse().find(({ metadata, record }) =>
    record.kind === 'executed' && record.execution.workItemId === identity.workItemId
    && record.execution.delegationId !== identity.delegationId
    && (metadata.runId === state.runId ? metadata.taskId === state.taskId : continuingAdoptedItem));
  if (previous?.record.kind !== 'executed') return;
  const { execution, result, checkpointNamespace } = previous.record;
  const { runId, taskId } = previous.metadata;
  if (!checkpointNamespace || typeof runId !== 'string' || typeof taskId !== 'string'
    || execution.capability !== identity.capability || result.reviewDecision) return;

  // Read only the settled sibling. The new call retains its own namespace and approval state.
  signal?.throwIfAborted();
  try {
    const saved = await checkpoint.getTuple({ configurable: { thread_id: threadId, checkpoint_ns: checkpointNamespace } });
    signal?.throwIfAborted();
    if (saved) return readCapabilityContinuation(saved.checkpoint.channel_values, {
      ...identity, runId, taskId, delegationId: execution.delegationId,
    });
  } catch {
    signal?.throwIfAborted();
    // The optional prior Worker context is unavailable. The public receipt remains in history.
  }
}

/** Root executes the work already selected by Supervisor. */
export function createExecuteSelectedWorkTool(options: CapabilityExecutionOptions & { checkpoint?: BaseCheckpointSaver }) {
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
    const { checkpoint } = options;
    const namespace = runtime.config.configurable?.checkpoint_ns;
    const checkpointNamespace = typeof namespace === 'string' && namespace ? namespace : undefined;
    const continuation = threadId && checkpoint && checkpointNamespace
      ? { workItemId: input.workItemId, capability: input.capability, runId: state.runId,
        taskId: state.taskId, delegationId: input.delegationId,
        workdir: getAgentRuntimeContext(runtime.config).workdir ?? null,
        authorizationGeneration: registry.authorizationGeneration }
      : undefined;
    const previousMessages = continuation && checkpoint && threadId
      ? await loadContinuation(checkpoint, threadId, state, continuation, runtime.config.signal)
      : undefined;
    const execution = await executeCapability({
      capability: compiledCapability,
      delegation: { id: input.delegationId, runId: state.runId, taskId: state.taskId,
        userRequest: work.goal, task: input.task, briefing: input.briefing },
      history: state.messages,
      continuation,
      previousMessages,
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
      ...(continuation && !execution.reviewDecision && { checkpointNamespace }),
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
