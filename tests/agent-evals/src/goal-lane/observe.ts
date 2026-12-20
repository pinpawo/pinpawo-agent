import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { getAgentMessageLane, getAgentMessageRunId, queryAgentMessages } from '../../../../packages/pet-agent/src/agent/messages';
import type { OrchestratorStateType } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { indentXmlBlock, xmlTextBlock } from '../../../../packages/pet-agent/src/prompts/xml';
import type { StudioPetModelObservation } from '../studio-pet-model-observer';

// Observe the accepted handoff, not an attempted route or the provisional user input.
export function observeTurn(state: OrchestratorStateType, calls: StudioPetModelObservation[]) {
  const { messages, runId } = state;
  const routes = queryAgentMessages(messages).entryRouting().select().messages;
  const accepted = routes.findIndex(m => ToolMessage.isInstance(m) && m.status !== 'error'
    && getAgentMessageRunId(m) === runId);
  const request = routes[accepted - 1];
  const action = request && AIMessage.isInstance(request) ? request.tool_calls?.[0] : null;
  const explicit = action?.args.goal ?? action?.args.objective ?? null;
  const goals = messages.filter(m => getAgentMessageLane(m) === 'goal');
  const expected = indentXmlBlock(xmlTextBlock('request', state.runUserRequest!), 4);
  const views = calls.flatMap(call => call.prompts.map(p => {
    const input = p.messages.map(m => m.text ?? '');
    const goal = input.filter(t => t.startsWith('<entry_goal '));
    const briefings = input.filter(t => t.startsWith('<delegation_briefing '));
    return {
      stage: call.stage, goals: goal.length, briefings: briefings.length,
      origin: goal[0]?.includes('origin="previous_run"') ? 'previous' : goal.length ? 'current' : null,
      matched: goal.some(t => t.includes(xmlTextBlock('entry_goal', state.runUserRequest!).slice('<entry_goal>'.length))),
      workerMatched: briefings.some(t => t.split('</run_user_request>')[0].includes(expected)),
    };
  }));
  return {
    explicit, count: goals.length, written: goals.filter(m => getAgentMessageRunId(m) === runId).length,
    latest: goals.at(-1)?.text ?? null, views,
  };
}
