import type { OrchestratorStateType } from '../state';
import type { RunSupervisorInput } from './runner';
import type { SupervisorControlContext } from './controlContext';

export function supervisorControlContext(input: RunSupervisorInput): SupervisorControlContext {
  return {
    state: input.state, runId: input.runId,
    userRequest: input.userRequest, mode: input.mode,
    allowedCapabilityNames: input.catalog.capabilityNames, messages: input.messages,
  };
}

export function buildRunSupervisorInput(params: {
  root: OrchestratorStateType;
  catalog: RunSupervisorInput['catalog'];
  capabilityDisclosure: RunSupervisorInput['capabilityDisclosure'];
  hint?: RunSupervisorInput['hint'];
  work: RunSupervisorInput['work'];
  mode: RunSupervisorInput['mode'];
}): RunSupervisorInput {
  const { root, catalog, capabilityDisclosure, work, mode } = params;
  if (!root.runUserRequest) throw new Error('Supervisor requires the current user request.');

  return {
    mode, work,
    inputId: `${mode}:${root.runId}:${root.runIterationCount}`,
    runId: root.runId, userRequest: root.runUserRequest,
    ...(params.hint === undefined ? {} : { hint: params.hint }),
    state: root.runSupervisorState, messages: root.messages, catalog, capabilityDisclosure,
  };
}
