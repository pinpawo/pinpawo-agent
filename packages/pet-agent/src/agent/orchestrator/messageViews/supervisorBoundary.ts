import type { RunnableConfig } from '@langchain/core/runnables';
import { getAgentMessageRunId, modelContextMessages, queryAgentMessages } from '../../messages';
import { readCapabilityExecutionPairs } from '../executionMessages';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import { selectMessageView } from './selection';
import { supervisorEvidence } from './supervisorEvidence';

export function selectSupervisorBoundaryMessages(input: RunSupervisorInput, config?: RunnableConfig) {
  // Keep current controls with their delivery. Show native pairs still in
  // history for adopted work, leaving older summaries intact.
  const { runId } = input;
  const messages = modelContextMessages(input.messages);
  const nativeRunIds = new Set([runId]);
  const items = new Set(input.workQueue.items.filter(item => item.status !== 'superseded').map(item => item.id));
  for (const { callMessage, record } of readCapabilityExecutionPairs(messages)) {
    if (record.kind === 'executed' && items.has(record.execution.workItemId)) {
      nativeRunIds.add(getAgentMessageRunId(callMessage)!);
    }
  }
  const selection = queryAgentMessages(messages).main().supervisor(runId).goals({ runId })
    .evidence(supervisorEvidence(input, nativeRunIds)).select();
  return selectMessageView(selection, { location: 'supervisor.boundary', runId, nativeRunIds }, config);
}
