import type { BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import {
  observeAgentMessageSelection, toolProtocolSafeMessages,
  type AgentMessageSelection, type AgentMessageSelectionDiagnostics,
} from '../../messages';
import { supervisorPlanReceipt } from '../runSupervisor/workProgress';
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
    /** Each role explicitly selects which runs can replay native dispatches. */
    nativeRunIds: ReadonlySet<string>;
  },
  config?: RunnableConfig,
) {
  const { canonicalMessageCount, selectedMessageIds, excluded } = selection.diagnostics;
  const diagnostics: MessageViewDiagnostics = {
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
  // A rejected dispatch can carry a plan. Apply the same Supervisor view
  // before its ToolMessage becomes historical data and loses its tool identity.
  const supervisor = options.location === 'supervisor.entry' || options.location === 'supervisor.boundary';
  const { messages, unpaired, projected } = renderExecutionHistory(
    selected, options.nativeRunIds, supervisor ? supervisorPlanReceipt : undefined,
  );
  for (const message of unpaired) {
    diagnostics.excluded.push({ messageId: ids.get(message)!, reason: 'unpaired_execution' });
  }
  for (const { call, receipt, data } of projected) {
    const callMessageId = ids.get(call)!;
    const resultMessageId = ids.get(receipt)!;
    ids.set(data, resultMessageId);
    diagnostics.excluded.push({ messageId: callMessageId, reason: 'execution_projected' });
    diagnostics.projected.push({ kind: 'previous_execution', callMessageId, resultMessageId });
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
  return { messages, diagnostics };
}
