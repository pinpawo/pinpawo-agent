import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { readPublishedNotes } from '../../../../packages/pet-agent/src/agent/messages/evidence';
import { getAgentMessageDelegationId, getAgentMessageLane } from '../../../../packages/pet-agent/src/agent/messages';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { call, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';
import { checkHost } from './host';
import { assertWorkerBriefing } from './worker-briefing';

test('Root: a note covers its full parallel tool batch, never the next silent delivery', async () => {
  const goal = 'Issue three permits.';
  const ledger: Effect[] = [];
  const act = new Script([
    call('update_plan', { add: [{ capability: 'west', objective: goal }] }),
    dispatch('west'), dispatch('west'), new AIMessage('Done.'),
  ]);
  const batch = new AIMessage({
    content: 'Issuing two permits.',
    tool_calls: [...call('issue_west').tool_calls!, ...call('issue_west').tool_calls!],
  });
  const subagent = new Script([batch, new AIMessage('Two issued.'), call('issue_west'), new AIMessage('Last issued.')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
    answer: new Script([call('plan_request', { goal })]), subagent, act,
  } });
  const result = await graph.invoke(buildOrchestratorRunInput([new HumanMessage(goal)]), {
    configurable: { thread_id: randomUUID(), registry: fixture('note-batch', ledger) },
  });
  assert.equal(ledger.length, 3);
  const published = result.messages.filter(m => getAgentMessageLane(m) === 'evidence');
  assert.deepEqual(published.map(m => m.type), ['ai', 'tool', 'tool', 'ai', 'ai']);
  assert.equal(published[0].text, batch.text);
  assert.deepEqual(published.slice(-2).map(m => m.text), ['Two issued.', 'Last issued.']);
  assert.deepEqual(act.inputs[3].filter(m => getAgentMessageLane(m) === 'evidence').map(m => m.id),
    published.map(m => m.id));
  assert.ok(!published.some(m => m.text.includes(ledger[2].code!)));
  const direct = act.inputs.at(-1)!;
  const notes = readPublishedNotes(direct);
  assert.equal(notes.length, 1);
  const followUp = assertWorkerBriefing(subagent.inputs[2], notes);
  assert.ok(!followUp.text.includes('Two issued.'));
  assert.deepEqual(followUp.text.match(/WH-[A-F0-9]{8}/g)?.sort(), ledger.slice(0, 2).map(e => e.code).sort());
  const [previous] = notes;
  assert.equal(previous.message_id, published[0].id);
  assert.equal(getAgentMessageDelegationId(published.at(-1)!), ledger[2].delegationId);
  assert.equal(previous.scope.delegationId, ledger[0].delegationId);
  const { message, results } = previous;
  assert.equal(message.content, batch.text);
  assert.deepEqual(results.map(r => r.tool_call_id), batch.tool_calls!.map(c => c.id));
  assert.deepEqual(JSON.stringify(results).match(/WH-[A-F0-9]{8}/g)?.sort(), ledger.slice(0, 2).map(e => e.code).sort());
});

for (const decision of ['approve', 'reject'] as const) {
  test('Host: concurrent deliveries across review and two FileSaver restarts, ' + decision, () => checkHost(decision));
}
