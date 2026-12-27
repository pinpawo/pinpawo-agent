import type { BaseMessage } from '@langchain/core/messages';
import { toolProtocolSafeMessages } from './protocol';
import type { AgentMessageSelection, AgentMessageSelectionDiagnostics } from './query';

export type AgentMessageProjectionDiagnostics<Reason extends string, Kind extends string> =
  AgentMessageSelectionDiagnostics<Reason | 'tool_protocol'> & {
    projected: Array<{ kind: Kind; callMessageId: string; resultMessageId: string }>;
  };

/**
 * Track canonical IDs across role exclusions and calls rendered as data.
 * A replacement inherits the receipt's identity, including its original index
 * when no ID was assigned. Protocol repair only affects the diagnostic view.
 */
export function projectMessageSelection<Reason extends string, Kind extends string>(
  selection: AgentMessageSelection,
  options: {
    exclude?: (message: BaseMessage) => Reason | undefined;
    render: (messages: readonly BaseMessage[]) => {
      messages: BaseMessage[];
      unpaired: BaseMessage[];
      projected: Array<{ call: BaseMessage; receipt: BaseMessage; data: BaseMessage }>;
    };
    kind: Kind;
    unpairedReason: Reason;
    projectedReason: Reason;
  },
) {
  const { canonicalMessageCount, selectedMessageIds, excluded } = selection.diagnostics;
  const diagnostics: AgentMessageProjectionDiagnostics<Reason, Kind> = {
    canonicalMessageCount, selectedMessageIds: [], excluded: [...excluded], projected: [],
  };
  const ids = new Map<BaseMessage, string>();
  const selected = selection.messages.filter((message, index) => {
    const messageId = selectedMessageIds[index];
    const reason = options.exclude?.(message);
    if (reason) {
      diagnostics.excluded.push({ messageId, reason });
      return false;
    }
    ids.set(message, messageId);
    return true;
  });
  const { messages, unpaired, projected } = options.render(selected);
  for (const message of unpaired) {
    diagnostics.excluded.push({ messageId: ids.get(message)!, reason: options.unpairedReason });
  }
  for (const { call, receipt, data } of projected) {
    const callMessageId = ids.get(call)!;
    const resultMessageId = ids.get(receipt)!;
    ids.set(data, resultMessageId);
    diagnostics.excluded.push({ messageId: callMessageId, reason: options.projectedReason });
    diagnostics.projected.push({ kind: options.kind, callMessageId, resultMessageId });
  }
  const visible = toolProtocolSafeMessages(messages);
  diagnostics.selectedMessageIds = visible.map(message => ids.get(message)!);
  if (visible.length !== messages.length) {
    const kept = new Set(visible);
    for (const message of messages) {
      if (!kept.has(message)) diagnostics.excluded.push({ messageId: ids.get(message)!, reason: 'tool_protocol' });
    }
  }
  return { messages, diagnostics };
}
