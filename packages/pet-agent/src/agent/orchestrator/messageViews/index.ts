import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { modelContextMessages, queryAgentMessages } from '../../messages';
import { readCapabilityExecutions } from '../executionMessages';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import { selectMessageView } from './selection';
import { boundaryExecutionRunIds } from './supervisorBoundary';
import { supervisorEntryExamples } from './supervisorEntry';
import { supervisorEvidence, supervisorHistory, supervisorReceipts } from './supervisorEvidence';

export { isWorkerHistoryNote, selectCapabilityMessages, selectWorkerHistory, selectWorkerMessages } from './capability';
export { selectEntryAnswerMessages } from './entryAnswer';
export type { MessageViewDiagnostics } from './selection';

function supervisorRunScope(input: RunSupervisorInput, visible: readonly BaseMessage[]) {
  const executions = readCapabilityExecutions(input.messages);
  const examples = input.mode === 'entry' ? supervisorEntryExamples(input) : undefined;
  const selectedRunIds = examples?.exampleRunIds ?? boundaryExecutionRunIds(input, visible, executions);
  // Share the execution scope across native dispatches, Evidence and history lookup.
  const directReadRunIds = new Set([input.runId, ...selectedRunIds]);
  return {
    directReadRunIds,
    history: supervisorHistory(executions, directReadRunIds),
    controlRunIds: [input.runId, ...(examples?.exampleRunIds ?? [])],
    exclude: examples?.exclude,
  };
}

export function selectSupervisorMessages(input: RunSupervisorInput, config?: RunnableConfig) {
  const { runId, mode } = input;
  const visible = modelContextMessages(input.messages);
  const { directReadRunIds, controlRunIds, exclude, history } = supervisorRunScope(input, visible);
  let query = queryAgentMessages(visible).main().goals({ runId });
  for (const id of controlRunIds) query = query.supervisor(id);
  const selection = query.evidence(supervisorEvidence(input, directReadRunIds)).select();
  const view = selectMessageView(selection, {
    location: `supervisor.${mode}`, runId, nativeDispatchRunIds: directReadRunIds, exclude,
  }, config);
  return {
    ...view,
    directReadRunIds,
    messages: supervisorReceipts(view.messages),
    history,
  };
}
