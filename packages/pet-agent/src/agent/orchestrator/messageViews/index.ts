import type { RunnableConfig } from '@langchain/core/runnables';
import type { RunSupervisorInput } from '../runSupervisor/runner';
import { selectSupervisorBoundaryMessages } from './supervisorBoundary';
import { selectSupervisorEntryMessages } from './supervisorEntry';
import { supervisorReceipts } from './supervisorEvidence';

export { isWorkerHistoryNote, selectCapabilityMessages, selectWorkerHistory, selectWorkerMessages } from './capability';
export { selectEntryAnswerMessages } from './entryAnswer';
export type { MessageViewDiagnostics } from './selection';

export function selectSupervisorMessages(input: RunSupervisorInput, config?: RunnableConfig) {
  const view = input.mode === 'entry'
    ? selectSupervisorEntryMessages(input, config)
    : selectSupervisorBoundaryMessages(input, config);
  return { ...view, messages: supervisorReceipts(view.messages) };
}
