import type { RunnableConfig } from '@langchain/core/runnables';
import { getAgentMessageRunId, queryAgentMessages } from '../../messages';
import { readCapabilityExecutionPairs } from '../executionMessages';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import { selectMessageView } from './selection';

export function selectSupervisorBoundaryMessages(input: RunSupervisorInput, config?: RunnableConfig) {
  // Keep current controls together with their delivery. A continued plan also
  // needs the native execution evidence for items adopted from previous runs.
  const selection = queryAgentMessages(input.messages).main().supervisor(input.runId).select();
  const nativeRunIds = new Set([input.runId]);
  if (input.work === 'plan') {
    const items = new Set(input.state.plan.map(item => item.id));
    for (const { callMessage, record } of readCapabilityExecutionPairs(selection.messages)) {
      if (record.kind === 'executed' && !record.execution.independent && items.has(record.execution.workItemId)) {
        nativeRunIds.add(getAgentMessageRunId(callMessage)!);
      }
    }
  }
  return selectMessageView(selection, { location: 'supervisor.boundary', nativeRunIds }, config);
}
