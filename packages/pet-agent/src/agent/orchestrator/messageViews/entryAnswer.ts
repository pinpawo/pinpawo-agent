import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  getAgentMessageRunId, isEntryRoutingMessage, isPublicConversationMessage, queryAgentMessages,
} from '../../messages';
import { selectMessageView } from './selection';

export function selectEntryAnswerMessages(
  { messages, runId }: { messages: readonly BaseMessage[]; runId: string },
  config?: RunnableConfig,
) {
  const selection = queryAgentMessages(messages).main().entryRouting().select();
  // Compaction may retain a route for audit after summarizing its user request.
  const requests = new Set(selection.messages.flatMap(message => {
    if (!HumanMessage.isInstance(message) || !isPublicConversationMessage(message)) return [];
    const id = getAgentMessageRunId(message);
    return id ? [id] : [];
  }));
  return selectMessageView(selection, {
    location: 'entry_answer.history',
    nativeRunIds: new Set([runId]),
    exclude: message => isEntryRoutingMessage(message) && !requests.has(getAgentMessageRunId(message) ?? '')
      ? 'entry_request_missing' : undefined,
  }, config);
}
