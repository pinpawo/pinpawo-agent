import type { OrchestratorStateType } from '../state';
import type { RunSupervisorInput } from './runner';
import type { SupervisorControlContext } from './controlContext';

/**
 * Entry means this run has not reached Supervisor yet; Boundary means it is
 * returning to its own turn. The snapshot records the run that entered it, so
 * this is a state read rather than a reconstruction from message shape — a
 * routing pair in the transcript is a consequence of the decision, not its
 * source of truth.
 */
export function readSupervisorMode(root: OrchestratorStateType): RunSupervisorInput['mode'] {
  return root.runSupervisorState.runId === root.runId ? 'boundary' : 'entry';
}

export function supervisorControlContext(input: RunSupervisorInput): SupervisorControlContext {
  return {
    state: input.state, runId: input.runId, taskId: input.taskId,
    userRequest: input.userRequest, mode: input.mode,
    allowedCapabilityNames: input.catalog.capabilityNames, messages: input.messages,
  };
}

export function buildRunSupervisorInput(params: {
  root: OrchestratorStateType;
  catalog: RunSupervisorInput['catalog'];
  capabilityDisclosure: RunSupervisorInput['capabilityDisclosure'];
  hint?: RunSupervisorInput['hint'];
  onceSettled?: boolean;
}): RunSupervisorInput {
  const { root, catalog, capabilityDisclosure } = params;
  if (!root.runUserRequest) throw new Error('Supervisor requires the current user request.');
  const onceSettled = params.onceSettled;
  const mode = onceSettled ? 'boundary' : readSupervisorMode(root);

  return {
    mode,
    ...(onceSettled ? { work: 'once' as const, onceSettled } : {}),
    inputId: `${mode}:${root.runId}:${root.runIterationCount}`,
    runId: root.runId, taskId: root.taskId, userRequest: root.runUserRequest,
    ...(params.hint === undefined ? {} : { hint: params.hint }),
    state: root.runSupervisorState, messages: root.messages, catalog, capabilityDisclosure,
  };
}
