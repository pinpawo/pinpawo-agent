import { HumanMessage, RemoveMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import { getAgentMessageLane, getAgentMessageRunId } from '../../../messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { evaluateGuard } from '../../../../guards';
import { currentIndependentReceipt } from '../../executionMessages';
import { previousSupervisorWork } from '../../runSupervisor/history';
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
    if (!state.runId) {
      throw new Error('Fresh runs must be initialized with buildOrchestratorRunInput.');
    }
    const freshMessages = state.messages.filter((message) => HumanMessage.isInstance(message)
      && !getAgentMessageLane(message) && getAgentMessageRunId(message) === state.runId);
    if (!freshMessages.length) throw new Error('Fresh run requires a HumanMessage bound to its runId.');
    // Old controls are read-only examples at Supervisor entry. Never restore
    // their work queue, discovery records or failed attempts in a fresh run.
    const { controls } = previousSupervisorWork(state.messages, state.runId);
    const staleSupervisorWork = state.messages.filter((message) => message.id
      && getAgentMessageLane(message) === 'supervisor' && getAgentMessageRunId(message) !== state.runId
      && !controls.has(message));
    return new Command({
      update: { messages: staleSupervisorWork.map(({ id }) => new RemoveMessage({ id: id! })) },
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
    const independent = currentIndependentReceipt(state.messages, state.runId);
    if (independent) preserveWorkItemIds.push(independent.workItemId);
    const replyExecutions = replyDeliverableExecutions(state.messages, state.runSupervisorState, state.runId, { includeIndependent: true });
    preserveWorkItemIds.push(...replyExecutions.map(({ execution }) => execution.workItemId));
    const compacted = await compactOrchestratorMessages({
      messages: state.messages,
      model: params.config.models.observe ?? params.config.models.act,
      options: {
        currentRunId: state.runId,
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
