import { HumanMessage, type BaseMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { xmlTextBlock } from '../../../prompts/xml';
import {
  GOAL_LANE, getAgentMessageLane, getAgentMessageRunId, withoutDeliveryReferences,
  observeAgentMessageSelection, projectMessageSelection,
  type AgentMessageSelection, type AgentMessageProjectionDiagnostics,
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

export type MessageViewDiagnostics = AgentMessageProjectionDiagnostics<
  RoleExclusion | 'execution_projected' | 'unpaired_execution', 'previous_execution'
>;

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
  const { messages, diagnostics } = projectMessageSelection(selection, {
    exclude: options.exclude,
    render: selected => renderExecutionHistory(selected, options.nativeRunIds),
    kind: 'previous_execution',
    unpairedReason: 'unpaired_execution',
    projectedReason: 'execution_projected',
  });
  observeAgentMessageSelection(options.location, diagnostics, config);
  return {
    messages: messages.map(message => presentMessage(message, options.runId, options.location === 'capability.input_messages')),
    diagnostics,
    nativeRunIds: options.nativeRunIds,
  };
}
