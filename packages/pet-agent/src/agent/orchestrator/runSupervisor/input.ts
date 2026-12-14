import type { OrchestratorStateType } from '../state';
import type { RunSupervisorInput } from './runner';
import type { SupervisorControlContext } from './controlContext';

/**
 * Plan starts at a boundary when Entry has adopted a saved plan through
 * continue, or after this run has established its own plan.
 */
export function readSupervisorMode(root: OrchestratorStateType): RunSupervisorInput['mode'] {
  return root.runSupervisorState.runId === root.runId ? 'boundary' : 'entry';
}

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
  mode?: RunSupervisorInput['mode'];
}): RunSupervisorInput {
  const { root, catalog, capabilityDisclosure, work } = params;
  if (!root.runUserRequest) throw new Error('Supervisor requires the current user request.');
  const mode = params.mode ?? (work === 'once' ? 'entry' : readSupervisorMode(root));

  return {
    mode,
    work, entryWork: root.runEntryWork,
    inputId: `${mode}:${root.runId}:${root.runIterationCount}`,
    runId: root.runId, userRequest: root.runUserRequest,
    ...(params.hint === undefined ? {} : { hint: params.hint }),
    state: root.runSupervisorState, messages: root.messages, catalog, capabilityDisclosure,
  };
}
