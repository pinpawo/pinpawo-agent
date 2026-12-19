import type { OrchestratorStateType } from '../state';
import type { RunSupervisorInput } from './runner';

export function buildRunSupervisorInput(params: {
  root: OrchestratorStateType;
  catalog: RunSupervisorInput['catalog'];
  capabilityDisclosure: RunSupervisorInput['capabilityDisclosure'];
  hint?: RunSupervisorInput['hint'];
  mode: RunSupervisorInput['mode'];
}): RunSupervisorInput {
  const { root, catalog, capabilityDisclosure, mode } = params;
  if (!root.runUserRequest) throw new Error('Supervisor requires the current user request.');

  return {
    mode,
    inputId: `${mode}:${root.runId}:${root.runIterationCount}`,
    runId: root.runId, userRequest: root.runUserRequest,
    ...(params.hint === undefined ? {} : { hint: params.hint }),
    state: root.runSupervisorState, messages: root.messages, catalog, capabilityDisclosure,
  };
}
