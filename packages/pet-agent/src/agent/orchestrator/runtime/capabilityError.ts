import { AIMessage } from '@langchain/core/messages';
import { Command, type NodeError } from '@langchain/langgraph';
import type { OrchestratorStateType } from '../state';
import { createRejectedCapabilityExecutionMessage } from '../executionMessages';

/** Root rechecks availability using the selected item. */
export class CapabilityUnavailableError extends Error {
  constructor(readonly workItemId: string, readonly goal: string) {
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

  return new Command({ goto: 'runSupervisor', update: {
    runPendingDelegation: null,
    messages: [createRejectedCapabilityExecutionMessage({
      callId: call.id!,
      workItemId: error.workItemId,
      goal: error.goal,
      content: JSON.stringify({ error: error.message, item: error.workItemId }),
      metadata: { runId: state.runId },
    })],
    runIterationCount: state.runIterationCount + 1,
  } });
}
