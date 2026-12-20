import assert from 'node:assert/strict';
import { AIMessage, ToolMessage } from '@langchain/core/messages';
import { getAgentMessageRunId, queryAgentMessages } from '../../../../packages/pet-agent/src/agent/messages';
import type { OrchestratorStateType } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { xmlTextBlock } from '../../../../packages/pet-agent/src/prompts/xml';
import type { StudioPetModelObservation } from '../studio-pet-model-observer';

// Only the successful receipt identifies an accepted handoff.
export function observeTurn(state: OrchestratorStateType, calls: StudioPetModelObservation[]) {
  const { messages, runId } = state;
  const query = queryAgentMessages(messages);
  const routes = query.entryRouting(runId).select().messages;
  const accepted = routes.findIndex(m => ToolMessage.isInstance(m) && m.status !== 'error');
  const request = routes[accepted - 1];
  const action = request && AIMessage.isInstance(request) ? request.tool_calls?.[0] : null;
  const explicit = action?.args.goal ?? action?.args.objective ?? null;
  const goals = query.goals('all').select().messages;
  const latest = goals.at(-1)?.text ?? null;
  const views = calls.flatMap(call => call.prompts.map(p => {
    const input = p.messages.map(m => m.text ?? '');
    const tag = call.stage === 'capability' ? 'run_user_request' : 'entry_goal';
    const goal = input.filter(t => t.startsWith('<' + tag + ' '));
    const briefings = input.filter(t => t.startsWith('<delegation_briefing '));
    return {
      stage: call.stage, goals: goal.length, briefings: briefings.length,
      origin: goal.at(-1)?.includes('origin="previous_run"') ? 'previous' : goal.length ? 'current' : null,
      matched: !!latest && !!goal.at(-1)?.endsWith(xmlTextBlock(tag, latest).slice(('<' + tag + '>').length)),
    };
  }));
  return {
    explicit, count: goals.length, written: goals.filter(m => getAgentMessageRunId(m) === runId).length,
    latest, views,
  };
}

// Check only views that were actually invoked. The model chooses how to proceed.
export function checkViews(turn: ReturnType<typeof observeTurn>) {
  assert.equal(turn.written, Number(Boolean(turn.explicit)));
  for (const view of turn.views) {
    const worker = view.stage === 'capability';
    const expected = worker ? turn.count : view.stage.startsWith('supervisor') && turn.latest ? 1 : 0;
    assert.equal(view.goals, expected, view.stage);
    if (expected) {
      assert.equal(view.origin, turn.written ? 'current' : 'previous', view.stage);
      assert.ok(view.matched, view.stage);
    }
    if (worker) assert.equal(view.briefings, 1);
  }
}
