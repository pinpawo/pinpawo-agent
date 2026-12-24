import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageLane } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../../packages/pet-agent/src/agent/orchestrator/state';
import { call, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';
import { checkHost } from './host';

test('Root: a note covers its full parallel tool batch, never the next silent delivery', async () => {
  const goal = 'Issue three permits.';
  const query = 'query_agent_messages';
  const ledger: Effect[] = [];
  const act: Script = new Script([
    call('update_plan', { add: [{ capability: 'west', objective: goal }] }),
    dispatch('west'), dispatch('west'),
    () => {
      const latest = readCapabilityExecutions(act.inputs.at(-1)!).at(-1)!;
      return call(query, { delegation_id: latest.execution.delegationId });
    },
    call(query), new AIMessage('Done.'),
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
  assert.equal(result.messages.filter(m => getAgentMessageLane(m) === 'evidence').length, 1);
  const records = act.inputs.at(-1)!.filter(m => ToolMessage.isInstance(m) && m.name === query)
    .map(m => JSON.parse(m.text).tool_records);
  assert.deepEqual(records[0], []);
  assert.equal(records[1].length, 1);
  const [previous] = records[1];
  assert.equal(previous.period, 'previous');
  assert.equal(previous.scope.delegationId, ledger[0].delegationId);
  const [{ message, results }] = previous.worker_progress;
  assert.equal(message.content, batch.text);
  assert.deepEqual(results.map((r: { tool_call_id: string }) => r.tool_call_id), batch.tool_calls!.map(c => c.id));
  assert.deepEqual(JSON.stringify(results).match(/WH-[A-F0-9]{8}/g)?.sort(), ledger.slice(0, 2).map(e => e.code).sort());
});

for (const decision of ['approve', 'reject'] as const) {
  test('Host: concurrent deliveries across review and two FileSaver restarts, ' + decision, () => checkHost(decision));
}
