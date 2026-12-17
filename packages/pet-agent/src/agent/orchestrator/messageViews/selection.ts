import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  observeAgentMessageSelection, toolProtocolSafeMessages,
  type AgentMessageSelection, type AgentMessageSelectionDiagnostics,
} from '../../messages';
import { renderExecutionHistory } from './executionHistory';

type ViewLocation = 'entry_answer.history' | 'supervisor.entry' | 'supervisor.boundary' | 'capability.input_messages';
type RoleExclusion = 'entry_request_missing' | 'supervisor_control_not_replayed';

export type MessageViewDiagnostics = AgentMessageSelectionDiagnostics<
  RoleExclusion | 'execution_projected' | 'unpaired_execution' | 'tool_protocol'
> & {
  projected: Array<{ kind: 'previous_execution'; callMessageId: string; resultMessageId: string }>;
};

/**
 * Account for each canonical record once, after role filtering and rendering.
 * The protocol pass here only describes model-visible history. Keep the input
 * intact for ID reservations, Toolkit consumers and checkpoint resumption.
 */
export function selectMessageView(
  selection: AgentMessageSelection,
  options: {
    location: ViewLocation;
    exclude?: (message: BaseMessage) => RoleExclusion | undefined;
    /** Omit to keep all native calls. Otherwise render older dispatches as data. */
    nativeRunIds?: ReadonlySet<string>;
  },
  config?: RunnableConfig,
) {
  const { canonicalMessageCount, selectedMessageIds, excluded } = selection.diagnostics;
  const diagnostics: MessageViewDiagnostics = {
    canonicalMessageCount, selectedMessageIds: [], excluded: [...excluded], projected: [],
  };
  // query.append() puts invocation-only messages after the canonical selection.
  // Exclude that suffix from history rendering and diagnostic ID accounting.
  const appended = selection.messages.slice(selectedMessageIds.length);
  const ids = new Map<BaseMessage, string>();
  let messages = selection.messages.filter((message, index) => {
    if (index >= selectedMessageIds.length) return false;
    const messageId = selectedMessageIds[index];
    const reason = options.exclude?.(message);
    if (reason) {
      diagnostics.excluded.push({ messageId, reason });
      return false;
    }
    ids.set(message, messageId);
    return true;
  });
  if (options.nativeRunIds) {
    const history = renderExecutionHistory(messages, options.nativeRunIds);
    for (const message of history.unpaired) {
      diagnostics.excluded.push({ messageId: ids.get(message)!, reason: 'unpaired_execution' });
    }
    for (const { call, receipt, data } of history.projected) {
      const callMessageId = ids.get(call)!;
      const resultMessageId = ids.get(receipt)!;
      ids.set(data, resultMessageId);
      diagnostics.excluded.push({ messageId: callMessageId, reason: 'execution_projected' });
      diagnostics.projected.push({ kind: 'previous_execution', callMessageId, resultMessageId });
    }
    messages = history.messages;
  }
  const visible = toolProtocolSafeMessages(messages);
  diagnostics.selectedMessageIds = visible.map(message => ids.get(message)!);
  if (visible.length !== messages.length) {
    const kept = new Set(visible);
    for (const message of messages) {
      if (!kept.has(message)) diagnostics.excluded.push({ messageId: ids.get(message)!, reason: 'tool_protocol' });
    }
  }
  observeAgentMessageSelection(options.location, diagnostics, config);
  return { messages: appended.length ? messages.concat(appended) : messages, diagnostics };
}
