import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageLane } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { runAgent } from '../../../../packages/pet-agent/src/agent/runAgent';
import { call, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';

const lookup = 'query_agent_messages';
const goal = 'Issue three independent receipts.';
const plan = () => call('update_plan', { add: [{ capability: 'west', objective: goal }] });
const evidence = (m: BaseMessage) => getAgentMessageLane(m) === 'evidence';
const issue = (content = '') => new AIMessage({
  content, tool_calls: [{ name: 'issue_west', id: 'reused', args: {} }],
});

for (const deliver of [true, false]) {
  test('SDK: publish only the annotated batch to private history, delivery=' + deliver, async () => {
    const threadId = randomUUID();
    const ledger: Effect[] = [];
    const registry = fixture('selection', ledger, false, true, 'x'.repeat(2_000));
    const act: Script = new Script([
      plan(), dispatch('west'), ...(deliver ? [call(lookup), call(lookup, { detail: 'full' }), () => {
        // A search term can itself disclose a fact from a private Note.
        const page = act.inputs.at(-1)!.find(m => ToolMessage.isInstance(m) && m.name === lookup)!;
        const { records } = JSON.parse(page.text);
        const delivery = records.find((r: { kind: string }) => r.kind === 'delivery');
        return call(lookup, { message_id: delivery.message_id, text_search: ledger[1].code });
      }] : []),
      new AIMessage('Reported.'),
    ]);
    const progress = 'Issuing the second receipt.';
    const subagent = new Script([issue(), issue(progress), issue(), new AIMessage(deliver ? 'Issued.' : '')]);
    const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
      act, subagent, answer: new Script([call('plan_request', { goal })]),
    } });
    const result = await runAgent(graph, { threadId, messages: [new HumanMessage(goal)] }, { registry });
    assert.equal(result.reply, 'Reported.');
    assert.ok(!result.messages.some(evidence));
    assert.ok(!JSON.stringify(result.messages).includes(progress));
    assert.doesNotMatch(JSON.stringify(result.messages), /WH-[A-F0-9]{8}/);
    const { values } = await graph.getState({ configurable: { thread_id: threadId, registry } });
    const [entry] = readCapabilityExecutions(values.messages);
    assert.equal(ledger.length, 3);
    assert.equal(entry.result.status, deliver ? 'returned' : 'missing_deliverable');
    assert.equal(entry.result.deliverables?.length, 1);
    const published: BaseMessage[] = values.messages.filter(evidence);
    assert.equal(published.length, deliver ? 2 : 0);
    if (!deliver) return;
    const issued = subagent.inputs.at(-1)!.filter(AIMessage.isInstance)
      .flatMap(message => message.tool_calls ?? []).filter(call => call.name === 'issue_west');
    assert.equal(issued.length, 3);
    assert.equal(issued[0].id, 'reused');
    assert.ok(issued[1].id);
    assert.equal(new Set(issued.map(call => call.id)).size, 3);
    assert.ok(published.every(HumanMessage.isInstance));
    const note = published.find(m => JSON.parse(m.text).kind === 'progress')!;
    const delivery = published.find(m => JSON.parse(m.text).kind === 'delivery')!;
    assert.notEqual(note.id, delivery.id);
    assert.deepEqual(note.text.match(/WH-[A-F0-9]{8}/g), [ledger[1].code]);
    assert.deepEqual(JSON.parse(delivery.text), {
      kind: 'delivery', scope: entry.result.delivery!.scope, status: 'returned',
      delivery: entry.result.delivery, deliverables: entry.result.deliverables,
    });
    assert.ok(values.messages.some((m: BaseMessage) => AIMessage.isInstance(m)
      && m.tool_calls?.some(c => c.name === lookup && c.args.text_search === ledger[1].code)));
    const results = act.inputs.at(-2)!.filter(m => ToolMessage.isInstance(m) && m.name === lookup);
    assert.equal(results.length, 2);
    for (const [i, m] of results.entries()) {
      const { records } = JSON.parse(m.text);
      assert.equal(records.length, 2);
      for (const row of records) {
        assert.equal(row.period, 'current');
        assert.equal(row.scope.delegationId, entry.execution.delegationId);
        assert.equal(row.work_item_id, entry.execution.workItemId);
      }
      const record = records.find((r: { message_id: string }) => r.message_id === note.id);
      assert.equal(record.kind, 'progress');
      const outcome = records.find((r: { message_id: string }) => r.message_id === delivery.id);
      assert.deepEqual(outcome.delivery, entry.result.delivery);
      assert.deepEqual(outcome.deliverables, entry.result.deliverables);
      assert.deepEqual(m.text.match(/WH-[A-F0-9]{8}/g), [ledger[1].code]);
      const { message, results } = record;
      assert.equal(message.content, progress);
      assert.equal(message.tool_calls[0].id, issued[1].id);
      assert.equal(results.length, 1);
      assert.equal(results[0].content.length > 2_000, i === 1);
      assert.equal(results[0].tool_call_id, issued[1].id);
    }
  });
}

test('Root: a new delivery cannot publish a note inherited from an unfinished delegation', async () => {
  const ledger: Effect[] = [];
  const act = new Script([plan(), dispatch('west'), dispatch('west'), new AIMessage('Reported.')]);
  const subagent = new Script([issue('Taking action.'), new AIMessage(''), new AIMessage('Issued.')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
    act, subagent, answer: new Script([call('plan_request', { goal })]),
  } });
  const threadId = randomUUID();
  const registry = fixture('inherited', ledger);
  await runAgent(graph, { threadId, messages: [new HumanMessage(goal)] }, { registry });
  const { values } = await graph.getState({ configurable: { thread_id: threadId, registry } });
  const [first, next] = readCapabilityExecutions(values.messages);
  assert.equal(ledger.length, 1);
  assert.equal(first.result.status, 'missing_deliverable');
  assert.equal(next.result.status, 'returned');
  assert.equal(first.execution.workItemId, next.execution.workItemId);
  assert.notEqual(first.execution.delegationId, next.execution.delegationId);
  const inherited = subagent.inputs.at(-1)!;
  assert.ok(inherited.some(m => ToolMessage.isInstance(m) && m.text.includes(ledger[0].code!)));
  const published: BaseMessage[] = values.messages.filter(evidence);
  assert.equal(published.length, 1);
  const body = JSON.parse(published[0].text);
  assert.equal(body.kind, 'delivery');
  assert.deepEqual(body.delivery, next.result.delivery);
  assert.ok(!published[0].text.includes(ledger[0].code!));
});
