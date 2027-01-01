import type { BaseMessage } from '@langchain/core/messages';
import { DeltaValue, Overwrite, ReducedValue, type AnyStateSchema } from '@langchain/langgraph';
import { getAgentMessageMetadata, setAgentMessageDelegationScope } from '../agent/messages';
import { isDelegationBriefingMessage } from '../agent/orchestrator/delegation';
import { isWorkerHistoryNote, selectWorkerHistory } from '../agent/orchestrator/messageViews';
import type { SubagentRunInput } from '../types/subagent';
import { summarizeWorkerHistory } from './workerSummary';

// A fresh delegation shares messages with the work item, but starts with each
// Toolkit's own defaults. Appending an empty array would keep the old results.
export function initialToolkitState(schema?: AnyStateSchema) {
  // Let StateSchema validate undefined once, applying defaults and transforms.
  return Object.fromEntries(Object.entries(schema?.fields ?? {}).map(([key, field]) => [
    key, ReducedValue.isInstance(field) || DeltaValue.isInstance(field) ? new Overwrite(undefined) : undefined,
  ]));
}

export type DeferredWorkerHistory = {
  // Earlier briefings for the next summary, or a gap kept only for accounting.
  messages: BaseMessage[];
  retryFrom?: string;
};

// Prepare one branch. The message channel is the actual Worker view, so the
// model and tools can append normally without reconstructing it per request.
export async function prepareWorkerMessages(
  input: SubagentRunInput, previous: BaseMessage[], fitsModelInput: (messages: BaseMessage[]) => boolean,
) {
  const { scope, modelHistory, briefing } = input.delegation!;
  const withHistory = (history: BaseMessage[]) => [...modelHistory, ...history, briefing];
  const fits = (history: BaseMessage[]) => fitsModelInput(withHistory(history));
  const history = selectWorkerHistory(previous, scope);
  // Keep earlier task boundaries for a later summary, outside the model view.
  const briefs = previous.filter(isDelegationBriefingMessage);
  if (!history.length || fits(history)) return { messages: withHistory(history), deferred: briefs };

  // A gap covers nothing. Refer back to the source checkpoint even when
  // the warning itself would exceed this delegation's budget.
  if (!fits([]) || (history.length === 1 && isWorkerHistoryNote(history[0]))) {
    return { messages: withHistory([]), deferred: [], retry: true };
  }
  const note = await summarizeWorkerHistory(input, history, briefs, fits, input.signal ?? input.runnableConfig?.signal);
  setAgentMessageDelegationScope(note, scope);
  if (!fits([note])) return { messages: withHistory([]), deferred: [note], retry: true };
  return { messages: withHistory([note]), deferred: [], retry: getAgentMessageMetadata(note).source !== 'worker_summary' };
}
