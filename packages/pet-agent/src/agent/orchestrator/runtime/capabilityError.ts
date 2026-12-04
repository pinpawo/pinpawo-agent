import { AIMessage } from '@langchain/core/messages';
import { Command, type NodeError } from '@langchain/langgraph';
import type { OrchestratorStateType } from '../state';
import { planDecisionFeedback } from '../runSupervisor/controlContext';
import type { SelectedWork } from '../runSupervisor/protocol';
import { createRejectedCapabilityExecutionMessage } from '../executionMessages';

/** Root rechecks availability using the already validated execution origin. */
export class CapabilityUnavailableError extends Error {
  constructor(readonly workItemId: string, readonly origin: SelectedWork['origin']) {
    super('Capability is no longer available.');
  }
}

/** Recover only correctable tool errors; other failures use Root termination. */
export function recoverCapabilityError(state: OrchestratorStateType, { error }: NodeError) {
  // Invalid Root tool arguments are an invariant failure: model inputs were
  // validated by Supervisor before the normalized handoff.
  if (!(error instanceof CapabilityUnavailableError)) return;
  const message = state.messages.at(-1);
  if (!AIMessage.isInstance(message) || message.tool_calls?.length !== 1) return;
  const call = message.tool_calls[0];
  const plan = state.runSupervisorState;
  const independent = error.origin.source === 'independent';

  return new Command({ goto: 'runSupervisor', update: {
    messages: [createRejectedCapabilityExecutionMessage({
      callId: call.id!,
      workItemId: error.workItemId,
      content: independent ? error.message : planDecisionFeedback(plan, error.message),
      ...(independent ? { independent: true as const } : {}),
      metadata: { runId: state.runId, taskId: state.taskId },
    })],
    runIterationCount: state.runIterationCount + 1,
    // This path returns to Supervisor without passing through its node, so it
    // carries the same "this run has entered" stamp. A rejected decision still
    // spent the turn; re-entering at Entry would just repeat it.
    ...(independent ? {} : { runSupervisorState: { ...plan, runId: state.runId } }),
  } });
}
