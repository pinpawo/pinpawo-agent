import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { modelContextMessages, queryAgentMessages } from '../../messages';
import { selectMessageView } from './selection';

export function selectEntryAnswerMessages(
  { messages, runId }: { messages: readonly BaseMessage[]; runId: string },
  config?: RunnableConfig,
) {
  // Keep validation failures for Entry's own retry. Earlier route arguments
  // would expose past goals even when the goal lane itself is excluded.
  const selection = queryAgentMessages(modelContextMessages(messages)).main().entryRouting(runId).select();
  return selectMessageView(selection, {
    location: 'entry_answer.history', runId, nativeDispatchRunIds: new Set([runId]),
  }, config);
}
