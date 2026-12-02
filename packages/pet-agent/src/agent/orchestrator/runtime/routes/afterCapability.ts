import { END } from '@langchain/langgraph';
import type { OrchestratorStateType } from '../../state';
import { DELEGATE_ONCE_TOOL_NAME, readCapabilityExecutions } from '../../executionMessages';

function currentExecution(state: OrchestratorStateType) {
  return readCapabilityExecutions(state.messages)
    .filter(({ metadata }) => metadata.runId === state.runId && metadata.taskId === state.taskId).at(-1);
}

export function afterCapability(state: OrchestratorStateType) {
  const latest = currentExecution(state);
  return latest?.result?.reviewDecision ? END : 'delegationBoundary';
}

export function afterDelegationBoundary(state: OrchestratorStateType) {
  return currentExecution(state)?.call.name === DELEGATE_ONCE_TOOL_NAME ? 'finishDelegationOnce' : 'runSupervisor';
}
