import type { BaseMessage } from '@langchain/core/messages';
import { readCapabilityExecutions } from '../executionMessages';
import type { RunSupervisorInput } from '../runSupervisor/runner';

/** Both a Worker return and a continuation use retained executions of current items. */
export function boundaryExecutionRunIds({ workQueue }: RunSupervisorInput, visible: readonly BaseMessage[]) {
  const items = new Set(workQueue.items.filter(item => item.status !== 'superseded').map(item => item.id));
  return readCapabilityExecutions(visible).flatMap(({ metadata, execution }) =>
    typeof metadata.runId === 'string' && items.has(execution.workItemId) ? [metadata.runId] : []);
}
