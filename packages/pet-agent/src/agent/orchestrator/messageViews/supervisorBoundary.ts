import type { BaseMessage } from '@langchain/core/messages';
import { acceptedEntryRoute } from '../../messages';
import type { MainExecution } from '../../messages/evidence';
import { allocatedWorkItemSerial } from '../../workQueue/queue';
import { readCapabilityExecutions } from '../executionMessages';
import type { RunSupervisorInput } from '../runSupervisor/runner';

export function boundaryExecutionRunIds(
  { messages, runId, workQueue }: RunSupervisorInput, visible: readonly BaseMessage[], executions: readonly MainExecution[],
) {
  // A continuation keeps the adopted queue's execution history across Worker returns.
  // Use the original pairs for membership only. Summarized pairs stay out of the model view.
  if (acceptedEntryRoute(messages, runId) === 'continue') {
    return executions.flatMap(({ metadata, execution }) =>
      typeof metadata.runId === 'string' && allocatedWorkItemSerial(workQueue, execution.workItemId) !== undefined
        ? [metadata.runId] : []);
  }

  const items = new Set(workQueue.items.filter(item => item.status !== 'superseded').map(item => item.id));
  return readCapabilityExecutions(visible).flatMap(({ metadata, execution }) =>
    typeof metadata.runId === 'string' && items.has(execution.workItemId) ? [metadata.runId] : []);
}
