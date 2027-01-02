import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import {
  EVIDENCE_LANE, getAgentMessageLane, setAgentMessageMetadata,
} from '../../../../packages/pet-agent/src/agent/messages';
import { collectWorkerEvidence, readPublishedNotes } from '../../../../packages/pet-agent/src/agent/messages/evidence';
import { createOrchestratorGraph } from '../../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { runAgent } from '../../../../packages/pet-agent/src/agent/runAgent';
import { codes } from '../current-work/cases';
import { call, dispatch, fixture, Script, type Effect, type Step } from '../queue-root-fixture';
import { deliveryCards, readWorkerExecutions } from './delivery';

const natural = 'Interim finding from the Worker.';
const query = 'query_agent_messages';
const evidence = (m: BaseMessage) => getAgentMessageLane(m) === EVIDENCE_LANE;

function step() {
  const action = call('issue_west');
  action.content = natural;
  action.additional_kwargs.reasoning_content = 'private thoughts';
  return action;
}

for (const repair of [false, true]) {
  test('Silent tool call: ' + (repair ? 'an omitted receipt cannot be recovered from an unpublished result' : 'deliver without a lookup'), async () => {
    const threadId = randomUUID();
    const ledger: Effect[] = [];
    const privateText = randomUUID();
    const registry = fixture(threadId, ledger, false, true, privateText);
    const goal = 'Issue one west receipt and return its code.';
    const followUp: Step = ids => call('delegate_capability', {
      item: ids.west, briefing: 'Supply the code from the existing receipt without issuing again.',
    });
    const act: Script = new Script([
      call('update_plan', { add: [{ capability: 'west', objective: goal }] }),
      dispatch('west'), ...(repair ? [followUp] : []),
      () => new AIMessage(readWorkerExecutions(act.inputs.at(-1)!).at(-1)!.delivery!.text),
    ]);
    class Worker extends Script {
      override async _generate(messages: BaseMessage[]) {
        const response = await super._generate(messages);
        if (response.generations[0].message.tool_calls?.length || response.generations[0].text) return response;
        const receipt = messages.find(m => ToolMessage.isInstance(m) && m.name === 'issue_west');
        if (repair) {
          assert.equal(receipt, undefined);
          assert.ok(!messages.some(m => m.text.includes(privateText) || m.text.includes(ledger[0].code!)));
          const text = 'No receipt available.';
          return { generations: [{ message: new AIMessage(text), text }] };
        }
        assert.ok(receipt && receipt.text.includes(privateText));
        const [code] = codes(receipt.text);
        return { generations: [{ message: new AIMessage(code), text: code }] };
      }
    }
    const subagent = new Worker([
      call('issue_west'), ...(repair ? [new AIMessage('Issued.')] : []), new AIMessage(''),
    ]);
    const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
      act, subagent, answer: new Script([call('plan_request', { goal })]),
    } });
    const result = await runAgent(graph, { threadId, messages: [new HumanMessage(goal)] }, { registry });
    assert.equal(ledger.length, 1);
    assert.equal(result.reply, repair ? 'No receipt available.' : ledger[0].code);
    assert.ok(!act.inputs.flat().some(m => m.name === query || m.text.includes(privateText)));
    const { values } = await graph.getState({ configurable: { thread_id: threadId, registry } });
    const records: BaseMessage[] = values.messages.filter(evidence);
    const cards = deliveryCards(goal, readWorkerExecutions(values.messages));
    assert.equal(cards.length, repair ? 2 : 1);
    assert.deepEqual(records.map(m => m.text), cards.map(c => c.card.delivery));
    assert.deepEqual(cards[0].card.deliverables, [{ uri: 'artifact://test/west/1' }]);
    assert.ok(!JSON.stringify(cards).includes(privateText));
    assert.equal(cards.at(-1)!.card.delivery, result.reply);
    if (repair) {
      assert.ok(!JSON.stringify(act.inputs[2]).includes(ledger[0].code!));
      assert.ok(!JSON.stringify(cards[0]).includes(ledger[0].code!));
    }
  });
}

test('Supervisor sees progress across both delegations while the public reply excludes the evidence lane', async () => {
  const threadId = randomUUID();
  const ledger: Effect[] = [];
  const registry = fixture('progress', ledger);
  const goal = 'Issue a receipt and prepare the report.';
  const act = new Script([
    call('update_plan', { add: [{ capability: 'west', objective: goal }] }),
    dispatch('west'), dispatch('west'), new AIMessage('Reported.'),
  ]);
  const subagent = new Script([step(), new AIMessage('Issued.'), new AIMessage('Prepared.')]);
  const answer = new Script([call('plan_request', { goal }), new AIMessage('Finished.')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { act, subagent, answer } });
  const invoke = (request: string) => runAgent(graph, { threadId, messages: [new HumanMessage(request)] }, { registry });
  const result = await invoke(goal);
  assert.equal(result.reply, 'Reported.');
  assert.equal(ledger.length, 1);
  assert.ok(act.inputs[2].some(m => evidence(m) && m.text === natural));
  assert.ok(!act.inputs.flat().some(m => m.name === query));
  const { values } = await graph.getState({ configurable: { thread_id: threadId, registry } });
  const records: BaseMessage[] = values.messages.filter(evidence);
  assert.deepEqual(records.map(m => m.type), ['ai', 'tool', 'ai', 'ai']);
  const [record] = readPublishedNotes(records);
  assert.equal(record.kind, 'progress');
  const cards = deliveryCards(goal, readWorkerExecutions(values.messages));
  assert.equal(cards.length, 2);
  assert.ok(!JSON.stringify(cards).includes(natural));
  assert.ok(!JSON.stringify(cards).includes(ledger[0].code!));
  assert.equal(record.scope.delegationId, ledger[0].delegationId);
  assert.equal(record.message.content, natural);
  assert.ok(record.results[0].content.includes(ledger[0].code!));
  const next = subagent.inputs.at(-1)!;
  assert.ok(next.some(m => HumanMessage.isInstance(m) && m.text.includes(natural) && m.text.includes(ledger[0].code!)));
  assert.ok(!next.some(m => ToolMessage.isInstance(m) && m.name === 'issue_west'));
  for (const input of act.inputs.slice(2)) assert.deepEqual(readPublishedNotes(input), [record]);
  assert.ok(!JSON.stringify([records, act.inputs]).includes('private thoughts'));
  await invoke('Thanks.');
  assert.ok(![...result.messages, ...answer.inputs.flat(), ...subagent.inputs.flat()].some(evidence));
  assert.ok(!answer.inputs.flat().some(m => m.text.includes(natural) || m.text.includes(ledger[0].code!)));
});

test('Only complete, non-synthetic batches with visible text in this delegation are published', () => {
  const scope = { lane: 'capability:west', runId: 'run', delegationId: 'worker' } as const;
  const action = step();
  action.content = [{ type: 'reasoning', reasoning: 'private' }, { type: 'text', text: natural }];
  const pair = (request: AIMessage, metadata = {}) => [setAgentMessageMetadata(request, metadata), new ToolMessage({
    name: 'issue_west', content: 'Issued.', tool_call_id: request.tool_calls![0].id!, artifact: { internal: true },
  })];
  const messages = [
    ...pair(action), new AIMessage('Final reply.'), ...pair(call('issue_west')),
    ...pair(step(), { runtimeNotice: 'subagent_budget' }),
    ...pair(step(), { synthetic: true }), step(),
  ].map(m => setAgentMessageMetadata(m, scope));
  messages.push(...pair(step()).map(m => setAgentMessageMetadata(m, { ...scope, delegationId: 'previous' })));
  const notes = collectWorkerEvidence(messages, scope);
  assert.equal(notes.length, 2);
  assert.equal(notes[0].text, natural);
  assert.ok(ToolMessage.isInstance(notes[1]));
  assert.equal(notes[1].tool_call_id, action.tool_calls![0].id);
  assert.ok(!JSON.stringify(notes).includes('private'));
  assert.ok(!JSON.stringify(notes).includes('internal'));
});

test('A rejected mixed batch cannot publish progress', async () => {
  const ledger: Effect[] = [];
  const goal = 'Issue a west receipt.';
  const act = new Script([
    call('update_plan', { add: [{ capability: 'west', objective: goal }] }),
    ids => new AIMessage({ content: '', tool_calls: [
      ...dispatch('west')(ids).tool_calls!, ...call('update_plan', { remove: [ids.west] }).tool_calls!,
    ] }),
    new AIMessage('Stopped.'),
  ]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
    act, answer: new Script([call('plan_request', { goal })]), subagent: new Script([]),
  } });
  const threadId = randomUUID();
  const registry = fixture('mixed', ledger);
  await runAgent(graph, { threadId, messages: [new HumanMessage(goal)] }, { registry });
  const { values } = await graph.getState({ configurable: { thread_id: threadId, registry } });
  assert.ok(act.inputs.at(-1)!.some(m => ToolMessage.isInstance(m)
    && m.name === 'delegate_capability' && m.status === 'error'));
  assert.equal(ledger.length, 0);
  assert.ok(!values.messages.some(evidence));
});
