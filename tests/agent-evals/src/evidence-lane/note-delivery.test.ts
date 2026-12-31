import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import type { EvidenceRecord } from '../../../../packages/pet-agent/src/agent/messages/evidence';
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
      return call(query, { kind: 'progress', delegation_id: latest.execution.delegationId });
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
  const published = result.messages.filter(m => getAgentMessageLane(m) === 'evidence');
  assert.deepEqual(published.map(m => m.type), ['ai', 'tool', 'tool', 'ai', 'ai']);
  assert.equal(published[0].text, batch.text);
  assert.deepEqual(published.slice(-2).map(m => m.text), ['Two issued.', 'Last issued.']);
  assert.deepEqual(act.inputs[3].filter(m => getAgentMessageLane(m) === 'evidence').map(m => m.id),
    published.map(m => m.id));
  assert.ok(!published.some(m => m.text.includes(ledger[2].code!)));
  const records = act.inputs.at(-1)!.filter(m => ToolMessage.isInstance(m) && m.name === query)
    .map(m => JSON.parse(m.text).records as Array<EvidenceRecord & { period: string; message_id: string }>);
  assert.deepEqual(records[0], []);
  assert.equal(records[1].length, 3);
  assert.equal(new Set(records[1].map(r => r.message_id)).size, 3);
  const [latest, ...earlier] = records[1];
  assert.equal(latest.kind, 'delivery');
  assert.equal(latest.period, 'current');
  assert.equal(latest.scope.delegationId, ledger[2].delegationId);
  assert.equal(latest.delivery.text, 'Last issued.');
  assert.deepEqual(earlier.map(r => r.kind).sort(), ['delivery', 'progress']);
  const previous = earlier.find(r => r.kind === 'progress');
  assert.ok(previous);
  assert.equal(previous.message_id, published[0].id);
  assert.equal(previous.period, 'previous');
  assert.equal(previous.scope.delegationId, ledger[0].delegationId);
  const { message, results } = previous;
  assert.equal(message.content, batch.text);
  assert.deepEqual(results.map(r => r.tool_call_id), batch.tool_calls!.map(c => c.id));
  assert.deepEqual(JSON.stringify(results).match(/WH-[A-F0-9]{8}/g)?.sort(), ledger.slice(0, 2).map(e => e.code).sort());
});

for (const decision of ['approve', 'reject'] as const) {
  test('Host: concurrent deliveries across review and two FileSaver restarts, ' + decision, () => checkHost(decision));
}
