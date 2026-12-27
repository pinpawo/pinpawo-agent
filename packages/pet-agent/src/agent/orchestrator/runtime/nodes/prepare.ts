import { HumanMessage, RemoveMessage } from '@langchain/core/messages';
import { Command } from '@langchain/langgraph';
import { getAgentMessageLane, getAgentMessageRunId } from '../../../messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { evaluateGuard } from '../../../../guards';
import { staleSupervisorMessageIds } from '../../messageViews/retention';
import { prepareSupervisorState } from '../../runSupervisor/state';
import { compactOrchestratorMessages } from '../../contextCompaction';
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
    const staleIds = staleSupervisorMessageIds(state.messages, state.runId);
    return new Command({
      update: {
        messages: staleIds.map(id => new RemoveMessage({ id })),
        runSupervisorState: prepareSupervisorState(state.runSupervisorState),
      },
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
    const compacted = await compactOrchestratorMessages({
      messages: state.messages,
      workItems: state.runSupervisorState.plan,
      model: params.config.models.observe ?? params.config.models.act,
      options: { currentRunId: state.runId },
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
