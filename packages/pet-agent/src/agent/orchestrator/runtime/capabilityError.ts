import { AIMessage } from '@langchain/core/messages';
import { Command, type LangGraphRunnableConfig, type NodeError } from '@langchain/langgraph';
import { parallelReturn, type CapabilityTask } from './parallelDelegations';
import { createRejectedCapabilityExecutionMessage } from '../executionMessages';

/** Root rechecks availability using the selected item. */
export class CapabilityUnavailableError extends Error {
  constructor(readonly workItemId: string) {
    super('Capability is no longer available.');
  }
}

/** A selected capability can become unavailable between planning and execution. */
export function recoverCapabilityError(state: CapabilityTask, { error }: NodeError, config: LangGraphRunnableConfig = {}) {
  // A malformed handoff is an invariant failure and goes through Root termination.
  if (!(error instanceof CapabilityUnavailableError)) return;
  const message = state.messages.at(-1);
  if (!AIMessage.isInstance(message) || message.tool_calls?.length !== 1) return;
  const call = message.tool_calls[0];

  const receipt = createRejectedCapabilityExecutionMessage({
    callId: call.id!,
    workItemId: error.workItemId,
    content: JSON.stringify({ error: error.message, item: error.workItemId }),
    metadata: { runId: state.runId },
  });
  if (state.parallel) return parallelReturn(state, receipt, config);
  return new Command({ goto: 'runSupervisor', update: {
    runPendingDelegation: null,
    messages: [receipt],
    runIterationCount: state.runIterationCount + 1,
  } });
}
