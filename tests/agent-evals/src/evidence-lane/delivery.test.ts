import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageLane, getAgentMessageDelegationId } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { readPublishedNotes } from '../../../../packages/pet-agent/src/agent/messages/evidence';
import { runAgent } from '../../../../packages/pet-agent/src/agent/runAgent';
import { call, compactionHistory, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';
import { assertWorkerBriefing } from './worker-briefing';

const lookup = 'query_agent_messages';
const goal = 'Issue three independent receipts.';
const plan = () => call('update_plan', { add: [{ capability: 'west', objective: goal }] });
const evidence = (m: BaseMessage) => getAgentMessageLane(m) === 'evidence';
const issue = (content = '') => new AIMessage({
  content, tool_calls: [{ name: 'issue_west', id: 'reused', args: {} }],
});

for (const deliver of [true, false]) {
  test('SDK: publish the annotated batch independently of final text, delivery=' + deliver, async () => {
    const threadId = randomUUID();
    const ledger: Effect[] = [];
    const registry = fixture('selection', ledger, false, true, 'x'.repeat(2_000));
    const act: Script = new Script([
      plan(), dispatch('west'), new AIMessage('Reported.'),
      call(lookup), call(lookup, { detail: 'full' }), () => {
        // A search term can itself disclose a fact from a private Note.
        const page = act.inputs.at(-1)!.find(m => ToolMessage.isInstance(m) && m.name === lookup)!;
        const { records } = JSON.parse(page.text);
        const delivery = records.find((r: { kind: string }) => r.kind === 'delivery');
        return call(lookup, { message_id: delivery.message_id, text_search: ledger[1].code });
      }, new AIMessage('Checked.'),
    ]);
    const progress = 'Issuing the second receipt.';
    const subagent = new Script([issue(), issue(progress), issue(), new AIMessage(deliver ? 'Issued.' : '')]);
    const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), contextWindowTokens: 12_000, models: {
      act, subagent, answer: new Script([
        call('plan_request', { goal }), call('plan_request', { goal: 'Check the earlier issuance.' }),
      ]),
      observe: new Script([new AIMessage('Three issued.')]),
    } });
    const result = await runAgent(graph, { threadId, messages: [new HumanMessage(goal)] }, { registry });
    assert.equal(result.reply, 'Reported.');
    assert.ok(!result.messages.some(evidence));
    assert.ok(!JSON.stringify(result.messages).includes(progress));
    assert.doesNotMatch(JSON.stringify(result.messages), /WH-[A-F0-9]{8}/);
    const { values } = await graph.getState({ configurable: { thread_id: threadId, registry } });
    const [entry] = readCapabilityExecutions(values.messages);
    const receipt = act.inputs[2].find(m => ToolMessage.isInstance(m) && m.name === 'delegate_capability');
    assert.ok(receipt?.id);
    assert.equal(entry.messageId, receipt.id);
    const { delivery, ...acknowledgement } = entry.result;
    assert.deepEqual(JSON.parse(receipt.text), { ...acknowledgement, message_id: receipt.id });
    assert.equal(ledger.length, 3);
    assert.equal(entry.result.status, 'returned');
    assert.equal(entry.result.stopReason, undefined);
    assert.equal(entry.result.deliverables?.length, 1);
    const published: BaseMessage[] = values.messages.filter(evidence);
    assert.deepEqual(published.map(m => m.type), deliver ? ['ai', 'tool', 'ai'] : ['ai', 'tool']);
    assert.deepEqual(act.inputs[2].filter(evidence).map(m => m.id), published.map(m => m.id));
    const issued = subagent.inputs.at(-1)!.filter(AIMessage.isInstance)
      .flatMap(message => message.tool_calls ?? []).filter(call => call.name === 'issue_west');
    assert.equal(issued.length, 3);
    assert.equal(issued[0].id, 'reused');
    assert.ok(issued[1].id);
    assert.equal(new Set(issued.map(call => call.id)).size, 3);
    const [note, resultMessage, tail] = published;
    assert.ok(AIMessage.isInstance(note) && ToolMessage.isInstance(resultMessage));
    assert.equal(note.text, progress);
    assert.equal(note.tool_calls?.[0].id, issued[1].id);
    assert.equal(resultMessage.tool_call_id, issued[1].id);
    assert.deepEqual(resultMessage.text.match(/WH-[A-F0-9]{8}/g), [ledger[1].code]);
    if (!deliver) {
      assert.equal(delivery, null);
      return;
    }
    assert.ok(delivery);
    assert.equal(tail.text, delivery.text);
    assert.ok(!('id' in delivery));
    assert.notEqual(note.id, entry.messageId);
    // A later turn may search the retired batch, including its public artifact reference.
    const checked = await runAgent(graph, {
      threadId, messages: [...compactionHistory(), new HumanMessage('Check the earlier issuance.')],
    }, { registry });
    assert.equal(checked.reply, 'Checked.');
    assert.doesNotMatch(JSON.stringify(checked.messages), /WH-[A-F0-9]{8}/);
    assert.equal(ledger.length, 3);
    const after = await graph.getState({ configurable: { thread_id: threadId, registry } });
    assert.ok(after.values.messages.some((m: BaseMessage) => AIMessage.isInstance(m)
      && m.tool_calls?.some(c => c.name === lookup && c.args.text_search === ledger[1].code)));
    const results = act.inputs.at(-2)!.filter(m => ToolMessage.isInstance(m) && m.name === lookup);
    assert.equal(results.length, 2);
    for (const [i, m] of results.entries()) {
      const { records } = JSON.parse(m.text);
      assert.equal(records.length, 2);
      for (const row of records) {
        assert.equal(row.period, 'previous');
        assert.equal(row.scope.delegationId, entry.execution.delegationId);
        assert.equal(row.work_item_id, entry.execution.workItemId);
      }
      const record = records.find((r: { message_id: string }) => r.message_id === note.id);
      assert.equal(record.kind, 'progress');
      const outcome = records.find((r: { message_id: string }) => r.message_id === entry.messageId);
      assert.equal(outcome.kind, 'delivery');
      assert.equal(outcome.status, 'returned');
      assert.deepEqual(outcome.scope, delivery.scope);
      assert.deepEqual(outcome.delivery, delivery);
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

test('Root: a new delivery cannot republish an inherited note from a textless delegation', async () => {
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
  assert.equal(first.result.status, 'returned');
  assert.equal(first.result.delivery, null);
  assert.equal(next.result.status, 'returned');
  assert.equal(first.execution.workItemId, next.execution.workItemId);
  assert.notEqual(first.execution.delegationId, next.execution.delegationId);
  assert.notEqual(first.messageId, next.messageId);
  const notes = readPublishedNotes(values.messages);
  assert.equal(notes.length, 1);
  const briefing = assertWorkerBriefing(subagent.inputs.at(-1)!, notes);
  assert.deepEqual(briefing.text.match(/WH-[A-F0-9]{8}/g), [ledger[0].code]);
  const published: BaseMessage[] = values.messages.filter(evidence);
  assert.deepEqual(published.map(getAgentMessageDelegationId),
    [first.execution.delegationId, first.execution.delegationId, next.execution.delegationId]);
  assert.deepEqual(published.map(m => m.type), ['ai', 'tool', 'ai']);
  assert.equal(published[0].text, 'Taking action.');
  assert.ok(published[1].text.includes(ledger[0].code!));
  assert.equal(next.result.delivery?.text, 'Issued.');
});
