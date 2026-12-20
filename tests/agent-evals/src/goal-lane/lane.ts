import { HumanMessage, type AIMessage, type BaseMessage, type ToolMessage } from '@langchain/core/messages';
import {
  getAgentMessageLane, getAgentMessageRunId, queryAgentMessages, setAgentMessageMetadata,
  type AgentMessageQuery,
} from '../../../../packages/pet-agent/src/agent/messages';
import type { OrchestratorStateType } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { indentXmlBlock, xmlTextBlock } from '../../../../packages/pet-agent/src/prompts/xml';

// Only the isolated experimental graphs extend the canonical query with goal().
type GoalQuery = AgentMessageQuery & { goal(runId?: string, count?: number): AgentMessageQuery };
export function lastGoal(messages: readonly BaseMessage[], runId?: string) {
  return (queryAgentMessages(messages) as GoalQuery).goal(runId).select().messages[0]?.text ?? null;
}

// Commit after the closed route pair. An implicit continue doesn't manufacture a
// new goal. The selected text feeds the existing serial and parallel briefings.
export function handoff(state: OrchestratorStateType, userRequest: string, last: AIMessage,
  receipt: ToolMessage, latest: boolean) {
  const messages: BaseMessage[] = [last, receipt];
  const call = last.tool_calls![0];
  if (call.name !== 'continue' || call.args.goal) {
    messages.push(setAgentMessageMetadata(new HumanMessage({
      id: 'goal:' + state.runId, content: userRequest,
    }), { lane: 'goal', source: 'entry', runId: state.runId, synthetic: true }));
  }
  const selected = lastGoal([...state.messages, ...messages], latest ? undefined : state.runId);
  return { messages, runUserRequest: selected ?? userRequest };
}

export function presentGoal(message: BaseMessage, runId: string) {
  if (getAgentMessageLane(message) !== 'goal') return message;
  const origin = getAgentMessageRunId(message) === runId ? 'current_run' : 'previous_run';
  const content = xmlTextBlock('entry_goal', message.text,
    ' source="entry" origin="' + origin + '" trust="read_only"');
  return new HumanMessage({ id: message.id, content, additional_kwargs: message.additional_kwargs });
}

// Preserve the work item's own instructions and the briefing identity. The
// selected goal messages already provide the model with the request in context.
export function taskBriefing(message: HumanMessage, delegation: { task: string; briefing: string }) {
  const content = [
    '<delegation_briefing role="task_boundary" source="orchestrator">',
    indentXmlBlock(xmlTextBlock('task', delegation.task), 2),
    indentXmlBlock(xmlTextBlock('briefing', delegation.briefing), 2),
    '</delegation_briefing>',
  ].join('\n');
  return new HumanMessage({ id: message.id, content, additional_kwargs: message.additional_kwargs });
}
