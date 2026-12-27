import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { xmlTextBlock } from '../../../prompts/xml';
import {
  GOAL_LANE, getAgentMessageLane, getAgentMessageRunId, withoutDeliveryReferences,
  observeAgentMessageSelection, toolProtocolSafeMessages,
  type AgentMessageSelection, type AgentMessageSelectionDiagnostics,
} from '../../messages';
import { renderExecutionHistory } from './executionHistory';

type ViewLocation = 'entry_answer.history' | 'supervisor.entry' | 'supervisor.boundary' | 'capability.input_messages';
type RoleExclusion = 'supervisor_control_not_replayed';

// Never rewrite the checkpoint. Both models see Entry's interpretation as
// read-only context at its original position, separate from the user's words.
function presentMessage(message: BaseMessage, runId: string, worker: boolean) {
  if (getAgentMessageLane(message) !== GOAL_LANE) return withoutDeliveryReferences(message);
  const origin = getAgentMessageRunId(message) === runId ? 'current_run' : 'previous_run';
  const content = xmlTextBlock(worker ? 'run_user_request' : 'entry_goal', message.text,
    ` role="goal_context" source="entry" origin="${origin}" trust="read_only"`);
  return new HumanMessage({ id: message.id, content, additional_kwargs: message.additional_kwargs });
}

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
    runId: string;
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
  const { messages, unpaired, projected } = renderExecutionHistory(selected, options.nativeRunIds);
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
  return {
    messages: messages.map(message => presentMessage(message, options.runId, options.location === 'capability.input_messages')),
    diagnostics,
  };
}
