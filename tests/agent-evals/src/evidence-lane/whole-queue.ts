import { ToolMessage } from '@langchain/core/messages';
import { queryAgentMessages } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { boundaryExecutionRunIds as production } from '../../../../packages/pet-agent/src/agent/orchestrator/messageViews/supervisorBoundary';
import type { WorkQueueSnapshot } from '../../../../packages/pet-agent/src/agent/workQueue/queue';
import { wholeQueue } from './whole-queue-hooks';

// The allocation cursor covers retired items, including unrelated side requests.
function allocated({ idPrefix, items, nextSerial }: WorkQueueSnapshot, id: string) {
  const serial = Number(id.slice(idPrefix.length + 1));
  return Number.isSafeInteger(serial) && serial > 0 && serial < (nextSerial ?? items.length + 1)
    && id === `${idPrefix}-${serial}`;
}

// Only vary the source of run IDs. Production still builds the actual model view and history tools.
export function boundaryExecutionRunIds(...args: Parameters<typeof production>) {
  if (!wholeQueue.getStore()) return production(...args);
  const [{ messages, runId, workQueue }] = args;
  const receipt = queryAgentMessages(messages).entryRouting(runId).select().messages.at(-1);
  if (!ToolMessage.isInstance(receipt) || receipt.status === 'error' || receipt.name !== 'continue') {
    return production(...args);
  }
  return readCapabilityExecutions(messages).flatMap(({ metadata, execution }) =>
    typeof metadata.runId === 'string' && allocated(workQueue, execution.workItemId) ? [metadata.runId] : []);
}
