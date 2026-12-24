import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageLane } from '../../../../packages/pet-agent/src/agent/messages';
import { readCapabilityExecutions } from '../../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { runAgent } from '../../../../packages/pet-agent/src/agent/runAgent';
import { call, dispatch, fixture, Script, type Effect } from '../queue-root-fixture';

const arm = Number(process.env.EVIDENCE_LANE ?? 0);
const lane = arm > 0;
const latest = arm === 3;
const toolName = latest ? 'collect_evidence' : 'publish_evidence';
const publish = (indices?: number[]) => call(toolName,
  latest ? { positions: indices } : { tool: 'issue_west', occurrences: indices });
const lookup = 'query_agent_messages';
const goal = 'Issue three independent receipts.';
const plan = () => call('update_plan', { add: [{ capability: 'west', objective: goal }] });

for (const deliver of [true, false]) {
  test('Root: only selected receipts, delivery=' + deliver, async () => {
    const threadId = randomUUID();
    const ledger: Effect[] = [];
    const registry = fixture('selection', ledger, false, true, 'x'.repeat(2_000));
    const act = new Script([
      plan(), dispatch('west'), ...(deliver ? [call(lookup), call(lookup, { detail: 'full' })] : []),
      new AIMessage('Reported.'),
    ]);
    const issue = () => {
      const request = call('issue_west');
      request.tool_calls![0].id = 'reused';
      return request;
    };
    const subagent = new Script([
      issue(), issue(),
      ...(lane ? [publish(latest ? [1, 1, 2] : [2, 2, 3]), publish(latest ? [1] : [2])] : []),
      issue(), new AIMessage(deliver ? 'Issued.' : ''),
    ]);
    const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
      act, subagent, answer: new Script([call('plan_request', { goal })]),
    } });
    const result = await runAgent(graph, { threadId, messages: [new HumanMessage(goal)] }, { registry });
    assert.equal(result.reply, 'Reported.');
    assert.ok(!result.messages.some(m => getAgentMessageLane(m) === 'evidence'));
    const { values } = await graph.getState({ configurable: { thread_id: threadId, registry } });
    const [entry] = readCapabilityExecutions(values.messages);
    assert.equal(ledger.length, 3);
    assert.equal(entry.result.status, deliver ? 'returned' : 'missing_deliverable');
    assert.equal(entry.result.deliverables?.length, 1);
    const evidence = values.messages.filter((m: AIMessage) => getAgentMessageLane(m) === 'evidence');
    assert.equal(evidence.length, Number(deliver && lane));
    if (!deliver) return;
    const results = act.inputs.at(-1)!.filter(m => ToolMessage.isInstance(m) && m.name === lookup);
    assert.equal(results.length, 2);
    for (const [i, m] of results.entries()) {
      const [record] = JSON.parse(m.text).tool_records;
      assert.equal(record.period, 'current');
      assert.equal(record.scope.delegationId, entry.execution.delegationId);
      assert.deepEqual(m.text.match(/WH-[A-F0-9]{8}/g), (lane ? [ledger[1]] : ledger).map(row => row.code));
      for (const pair of record.pairs) {
        assert.equal(pair.output.length > 2_000, i === 1);
        assert.equal(pair.call_id, i === 1 ? 'reused' : undefined);
      }
    }
  });
}

test('Root: a later delivery cannot publish a receipt from an earlier delegation by accident', async () => {
  const threadId = randomUUID();
  const ledger: Effect[] = [];
  const registry = fixture('inherited', ledger);
  const act = new Script([plan(), dispatch('west'), dispatch('west'), new AIMessage('Reported.')]);
  const subagent = new Script([
    call('issue_west'), ...(lane ? [publish()] : []), new AIMessage(''),
    ...(lane ? [publish()] : []), new AIMessage('Issued.'),
  ]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
    act, subagent, answer: new Script([call('plan_request', { goal })]),
  } });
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
  if (lane) {
    const choices = inherited.filter(m => ToolMessage.isInstance(m) && m.name === toolName);
    assert.deepEqual(choices.map(m => JSON.parse(m.text).selected), [1, 0]);
  }
  assert.ok(!values.messages.some((m: AIMessage) => getAgentMessageLane(m) === 'evidence'));
});

// A collection concurrent with a new issue can only reference the prior batch.
// Two concurrent selections may overlap, without duplicating the actual record.
test('Root: collecting while another tool executes sees only completed batches', async () => {
  const batch = (...steps: AIMessage[]) => new AIMessage({ content: '', tool_calls: steps.flatMap(m => m.tool_calls!) });
  const issue = () => call('issue_west');
  const ledger: Effect[] = [];
  const act = new Script([plan(), dispatch('west'), call(lookup), new AIMessage('Reported.')]);
  const subagent = new Script([batch(issue(), issue()),
    batch(issue(), ...(lane ? [publish(), publish([2])] : [])), new AIMessage('Done.')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
    act, subagent, answer: new Script([call('plan_request', { goal })]),
  } });
  await runAgent(graph, { threadId: randomUUID(), messages: [new HumanMessage(goal)] },
    { registry: fixture('mixed', ledger) });
  assert.equal(ledger.length, 3);
  const choices = subagent.inputs.at(-1)!.filter(m => ToolMessage.isInstance(m) && m.name === toolName);
  assert.deepEqual(choices.map(m => JSON.parse(m.text).available), lane ? [2, 2] : []);
  const reply = act.inputs.at(-1)!.find(m => ToolMessage.isInstance(m) && m.name === lookup);
  assert.ok(reply);
  assert.deepEqual(reply.text.match(/WH-[A-F0-9]{8}/g)?.sort(),
    ledger.slice(0, lane ? 2 : 3).map(row => row.code).sort());
});
