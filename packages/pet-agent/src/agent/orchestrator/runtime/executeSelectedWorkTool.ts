import { tool, type ToolRuntime } from '@langchain/core/tools';
import { AIMessage, BaseMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint';
import { buildReviewStopMessage } from '../interrupt/reviewStop';
import { delegateCapabilitySchema, type CapabilityExecutionInput, type SelectedWork } from '../runSupervisor/protocol';
import { identity } from '../runSupervisor/controlContext';
import type { OrchestratorStateType } from '../state';
import { createCapabilityExecutor, type CapabilityExecutionOptions } from '../capabilityExecution';
import { getInvokeOptions, getInvokeRegistry, readThreadId } from './config';
import { createCapabilityExecutionMessage, DELEGATE_CAPABILITY_TOOL_NAME, readCapabilityExecutionPairs } from '../executionMessages';
import { createCapabilityCatalog } from '../runSupervisor/capabilityCatalog';
import { CapabilityUnavailableError } from './capabilityError';
import { readDelegationHandoff } from './delegationHandoff';
import { getAgentMessageMetadata } from '../../messages';
import { DELEGATION_BRIEFING_SOURCE } from '../delegation';

async function loadPlanContinuation(checkpoint: BaseCheckpointSaver | undefined, threadId: string | null,
  state: OrchestratorStateType, work: SelectedWork) {
  if (!checkpoint || !threadId || work.origin.source !== 'plan') return;
  const { runId, taskId } = state;
  const currentRunMessages = state.messages.filter(message => {
    const metadata = getAgentMessageMetadata(message);
    return metadata.runId === runId && metadata.taskId === taskId;
  });
  // Choose the last actual execution before testing whether its work can be continued.
  const previous = readCapabilityExecutionPairs(currentRunMessages).reverse().find(({ record }) => record.kind === 'executed');
  if (previous?.source !== 'plan' || previous.record.kind !== 'executed') return;
  const { execution, result, checkpointNamespace } = previous.record;
  if (!checkpointNamespace || execution.workItemId !== work.item.id || execution.capability !== work.item.capability
    || result.reviewDecision) return;

  // A completed sibling checkpoint is read as input, while the new call keeps its own checkpoint.
  const saved = await checkpoint.getTuple({ configurable: { thread_id: threadId, checkpoint_ns: checkpointNamespace } });
  const messages = saved?.checkpoint.channel_values.messages;
  if (!Array.isArray(messages) || !messages.every(BaseMessage.isInstance)) return;
  const briefingIndex = messages.findIndex(message => {
    const metadata = getAgentMessageMetadata(message);
    return metadata.source === DELEGATION_BRIEFING_SOURCE && metadata.delegationId === execution.delegationId
      && metadata.runId === runId && metadata.taskId === taskId;
  });
  const briefing = messages[briefingIndex];
  if (!briefing) return;
  const { previousMessageCount } = getAgentMessageMetadata(briefing);

  // Inherited Worker messages immediately precede the briefing. Its outputs follow it.
  const inheritedCount = typeof previousMessageCount === 'number' && Number.isSafeInteger(previousMessageCount)
    && previousMessageCount >= 0 && previousMessageCount <= briefingIndex ? previousMessageCount : 0;
  const privateMessages = messages.slice(briefingIndex - inheritedCount).filter(message =>
    message !== briefing && getAgentMessageMetadata(message).runtimeNotice !== 'subagent_budget');
  const last = privateMessages.at(-1);
  if (AIMessage.isInstance(last) && !last.tool_calls?.length && last.text === result.delivery?.text) privateMessages.pop();
  if (privateMessages.length) return { delegationId: execution.delegationId, messages: privateMessages };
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
    const previousAttempt = await loadPlanContinuation(options.checkpoint, threadId, state, work);
    const namespace = runtime.config.configurable?.checkpoint_ns;
    const execution = await executeCapability({
      capability: compiledCapability,
      delegation: { id: input.delegationId, runId: state.runId, taskId: state.taskId,
        userRequest: work.goal, task: input.task, briefing: input.briefing },
      history: state.messages,
      ...(previousAttempt && { previousAttempt }),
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
      ...(work.origin.source === 'plan' && options.checkpoint && typeof namespace === 'string' && namespace
        && { checkpointNamespace: namespace }),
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
