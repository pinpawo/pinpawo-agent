import { HumanMessage, RemoveMessage, type BaseMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import { getAgentMessageLane, getAgentMessageRunId, setAgentMessageMetadata } from '../../../messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { evaluateGuard } from '../../../../guards';
import { currentIndependentReceipt } from '../../executionMessages';
import { compactOrchestratorMessages } from '../../contextCompaction';
import { replyDeliverableExecutions } from '../../replyDeliverables';
import {
  contextCompactionWatermarkGuard,
  ORCHESTRATOR_GUARD_POSITION,
} from '../../guardDefinitions';
import type { OrchestratorStateType } from '../../state';
import type { OrchestratorConfig } from '../../types';
import { guardDecisionEmitter } from '../guards/decisionEvents';

export function createPrepareNode() {
  return async function prepare(state: OrchestratorStateType, runnableConfig?: RunnableConfig) {
    if (!state.runId || !state.taskId) {
      throw new Error('Fresh runs must be initialized with buildOrchestratorRunInput.');
    }
    const freshMessages = state.messages.filter((message) => HumanMessage.isInstance(message)
      && !getAgentMessageLane(message) && getAgentMessageRunId(message) === state.runId);
    if (!freshMessages.length) throw new Error('Fresh run requires a HumanMessage bound to its runId.');
    const taskId = state.taskId;
    const messages: BaseMessage[] = freshMessages.map((message) =>
      setAgentMessageMetadata(new HumanMessage({ ...message }), { taskId }));
    // Supervisor work is selected only by its own run, and Entry continue adopts
    // plan facts rather than transcript, so earlier runs' work is unreachable.
    const staleSupervisorWork = state.messages.filter((message) => message.id
      && getAgentMessageLane(message) === 'supervisor' && getAgentMessageRunId(message) !== state.runId);
    return new Command({
      update: { messages: [...staleSupervisorWork.map(({ id }) => new RemoveMessage({ id: id! })), ...messages] },
      goto: 'compactContext',
    });
  };
}

export function createCompactContextNode(params: {
  config: Pick<OrchestratorConfig, 'models' | 'contextWindowTokens' | 'generationReserveTokens'>;
}) {
  return async function compactContext(
    state: OrchestratorStateType, runnableConfig?: RunnableConfig, initialInputTokens?: number,
  ) {
    const outcome = evaluateGuard(contextCompactionWatermarkGuard, {
      state: { messages: state.messages, initialInputTokens },
      config: {
        contextWindowTokens: params.config.contextWindowTokens,
        generationReserveTokens: params.config.generationReserveTokens,
      },
      position: ORCHESTRATOR_GUARD_POSITION.CONTEXT_COMPACTION,
    }, { emit: guardDecisionEmitter(runnableConfig), runId: state.runId });
    if (outcome.kind !== 'maintain') {
      return {};
    }
    const preserveWorkItemIds = state.runSupervisorState.plan
      .filter((task) => task.status !== 'completed' && task.status !== 'superseded').map((task) => task.id);
    const independent = currentIndependentReceipt(state.messages, state.runId, state.taskId);
    if (independent) preserveWorkItemIds.push(independent.workItemId);
    const replyExecutions = replyDeliverableExecutions(state.messages, state.runSupervisorState, state.runId, state.taskId);
    preserveWorkItemIds.push(...replyExecutions.map(({ execution }) => execution.workItemId));
    const compacted = await compactOrchestratorMessages({
      messages: state.messages,
      model: params.config.models.observe ?? params.config.models.act,
      options: {
        taskId: state.taskId,
        preserveWorkItemIds,
      },
      runnableConfig,
    });
    if (!compacted.compacted) {
      return {};
    }
    return {
      messages: compacted.messages,
    };
  };
}
