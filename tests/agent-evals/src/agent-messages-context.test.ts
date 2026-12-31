import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageLane, getAgentMessageRunId } from '../../../packages/pet-agent/src/agent/messages';
import { isDelegationBriefingMessage } from '../../../packages/pet-agent/src/agent/orchestrator/delegation';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { visibleItems } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { projectedReceiptText } from './delegation-receipt';
import { call, compactionHistory, complete, dispatch, fixture, Script, type Effect } from './queue-root-fixture';

const lane = (name: string | null) => (message: BaseMessage) => getAgentMessageLane(message) === name;
const ids = (messages: BaseMessage[]) => messages.map(m => m.id);

test('the Supervisor reads native Worker batches across handoffs and can query them without leaking to other Workers', async () => {
  const goal = randomUUID();
  const note = randomUUID();
  const ledger: Effect[] = [];
  const answer = new Script([call('continue'), call('plan_request', { goal })]);
  const act = new Script([
    call('update_plan', { add: ['north', 'east'].map(capability => ({ capability, objective: randomUUID() })) }),
    dispatch('north'), call('query_agent_messages', { kind: 'progress', capability: 'north', detail: 'full' }),
    dispatch('east'), new AIMessage('Both desks checked.'),
  ]);
  const subagent = new Script([
    new AIMessage({ content: note, tool_calls: call('issue_north').tool_calls }),
    new AIMessage('North issued.'), new AIMessage('East checked.'),
  ]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { answer, act, subagent } });
  const root = await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Check both desks.')]), {
    configurable: { thread_id: randomUUID(), registry: fixture(randomUUID(), ledger) },
  });
  const history: BaseMessage[] = root.messages;
  const rootIds = new Set(ids(history));
  const fromRoot = (input: BaseMessage[]) => ids(input.filter(m => rootIds.has(m.id)));
  const [user, north, northResult, east, eastResult] = history.filter(lane(null));
  const [target] = history.filter(lane('goal'));
  const [plan, planResult, lookup, savedLookup] = history.filter(lane('supervisor'));
  const [entry, retry] = answer.inputs;
  const [initial, , afterNorth, lookedUp, afterEast] = act.inputs;
  const [firstWorker, issued, otherWorker] = subagent.inputs;

  // A failed continue is visible to Entry for correction. Only the accepted route reaches Root.
  assert.deepEqual(fromRoot(entry), [user.id]);
  const correction = retry.filter(lane('entry_routing'));
  assert.equal(correction.length, 2);
  assert.ok(ToolMessage.isInstance(correction[1]) && correction[1].status === 'error');
  assert.ok(correction.every(m => !rootIds.has(m.id)));
  assert.equal(history.filter(lane('entry_routing')).length, 2);
  assert.equal(target.text, goal);
  assert.deepEqual(fromRoot(initial), [user.id, target.id]);
  assert.deepEqual(visibleItems(initial), []);
  assert.deepEqual(visibleItems(afterNorth), root.workQueue?.items);
  assert.deepEqual(fromRoot(firstWorker), [user.id, target.id]);
  const evidence = history.filter(lane('evidence'));
  assert.deepEqual(evidence.map(m => m.type), ['ai', 'tool', 'ai', 'ai']);
  const [progress, result, northTail, eastTail] = evidence;
  assert.deepEqual(fromRoot(afterNorth), ids([user, target, plan, planResult, north, northResult, progress, result, northTail]));
  assert.deepEqual(fromRoot(otherWorker), ids([user, target, north, northResult]));
  assert.deepEqual(fromRoot(afterEast), ids([user, target, plan, planResult, north, northResult,
    progress, result, northTail, lookup, savedLookup, east, eastResult, eastTail]));

  // Match actual model inputs to both the private Worker exchange and its published record.
  const [action, receipt] = issued.filter(lane('capability:north'));
  assert.equal(action.text, note);
  assert.equal(ledger.length, 1);
  const [{ code }] = ledger;
  assert.ok(code && ToolMessage.isInstance(receipt) && receipt.text.includes(code));
  assert.deepEqual(ids([progress, result]), ids([action, receipt]));
  assert.equal(progress.text, note);
  assert.equal(result.text, receipt.text);
  const read = lookedUp.find(m => ToolMessage.isInstance(m) && m.name === 'query_agent_messages');
  assert.ok(ToolMessage.isInstance(read) && ToolMessage.isInstance(savedLookup));
  const { records } = JSON.parse(read.text);
  assert.equal(records.length, 1);
  assert.equal(records[0].message_id, progress.id);
  assert.equal(records[0].message.content, note);
  assert.equal(records[0].results[0].content, receipt.text);
  assert.equal(savedLookup.tool_call_id, read.tool_call_id);
  const outside = JSON.stringify([otherWorker, history.filter(m => getAgentMessageLane(m) !== 'evidence')]);
  assert.ok(!outside.includes(note) && !outside.includes(code));
});

test('implicit and explicit continuation share the item but expose different goals to the returning Supervisor', async () => {
  const original = randomUUID();
  const revised = randomUUID();
  const answer = new Script([
    call('plan_request', { goal: original }), call('continue'), call('continue', { goal: revised }),
  ]);
  const act = new Script([
    call('update_plan', { add: [{ capability: 'north', objective: randomUUID() }] }),
    dispatch('north'), new AIMessage('Paused.'), dispatch('north'), new AIMessage('Paused again.'),
    dispatch('north'), complete('north'), new AIMessage('Done.'),
  ]);
  const subagent = new Script([new AIMessage(randomUUID() + ']]>'), new AIMessage(randomUUID()), new AIMessage(randomUUID())]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: { answer, act, subagent } });
  const config = { configurable: { thread_id: randomUUID(), registry: fixture(randomUUID(), []) } };
  const turn = (text: string) => graph.invoke(buildOrchestratorRunInput([new HumanMessage(text)]), config);
  const first = await turn('Begin.');
  const second = await turn('Continue.');
  const third = await turn('Continue with a correction.');
  const history: BaseMessage[] = third.messages;
  const goals = history.filter(lane('goal'));
  assert.deepEqual(goals.map(m => [getAgentMessageRunId(m), m.text]), [[first.runId, original], [third.runId, revised]]);
  assert.ok(first.workQueue);
  const [item] = first.workQueue.items;
  const [, , , resumed, , corrected] = act.inputs;
  for (const [index, input] of [resumed, corrected].entries()) {
    const runId = [second.runId, third.runId][index];
    const user = history.find(m => HumanMessage.isInstance(m) && lane(null)(m) && getAgentMessageRunId(m) === runId);
    assert.ok(user);
    const entry = answer.inputs[index + 1];
    const worker = subagent.inputs[index + 1];
    assert.equal(entry.at(-1)?.id, user.id);
    assert.ok(entry.every(lane(null)));
    // Adopted work retains native receipts for Supervisor, but only data for Entry and Worker.
    const prior = history.slice(0, history.indexOf(user)).filter(m => ToolMessage.isInstance(m) && lane(null)(m));
    assert.equal(prior.length, index + 1);
    assert.deepEqual(ids(input.filter(ToolMessage.isInstance)), ids(prior));
    for (const receipt of prior) {
      const payload = JSON.parse(receipt.text);
      assert.equal(payload.message_id, receipt.id);
      assert.ok(!Object.hasOwn(payload.delivery, 'id'));
      const { delivery, ...acknowledgement } = payload;
      assert.deepEqual(JSON.parse(input.find(m => m.id === receipt.id)!.text), acknowledgement);
      assert.equal(input.filter(m => lane('evidence')(m) && m.text === delivery.text).length, 1);
      for (const view of [entry, worker]) {
        const data = view.find(m => m.id === receipt.id);
        assert.ok(AIMessage.isInstance(data));
        assert.equal(projectedReceiptText(data.text), receipt.text);
      }
    }
    assert.deepEqual(visibleItems(input), [item]);
    assert.deepEqual(ids(input.filter(lane('goal'))), ids(goals.filter(m => getAgentMessageRunId(m) === runId)));
    assert.deepEqual(ids(worker.filter(lane('goal'))), ids(goals.slice(0, index + 1)));
    assert.ok(!JSON.stringify([entry, input]).includes(original));
    assert.ok(worker.some(m => m.text.includes(original)));
    assert.equal(input.some(m => m.text.includes(revised)), index === 1);
    const inherited = worker.filter(lane('capability:north'));
    assert.deepEqual(inherited.map(getAgentMessageRunId), [first.runId, second.runId].slice(0, index + 1));
    const at = worker.findIndex(m => m.id === user.id);
    assert.ok(at >= 0 && at < worker.indexOf(inherited[0]));
    assert.ok(isDelegationBriefingMessage(worker.at(-1)!));
    assert.equal(worker.filter(isDelegationBriefingMessage).length, 1);
  }
});

test('compacted delivery stays queryable when a delegation ends the decision that read it', async () => {
  const code = randomUUID();
  const lookup = () => call('query_agent_messages', { kind: 'delivery', capability: 'north', detail: 'full' });
  const act = new Script([
    call('update_plan', { add: ['north', 'east'].map(capability => ({ capability, objective: randomUUID() })) }),
    dispatch('north'), complete('north'), new AIMessage('Paused.'),
    lookup(), dispatch('east'), lookup(), new AIMessage('Done.'),
  ]);
  const observe = new Script([new AIMessage('North is complete. East is pending.')]);
  const subagent = new Script([new AIMessage(code), new AIMessage('East checked.')]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), contextWindowTokens: 12_000,
    models: { act, subagent, observe, answer: new Script([call('plan_request', { goal: 'Check both.' }), call('continue')]) },
  });
  const config = { configurable: { thread_id: randomUUID(), registry: fixture(randomUUID(), []) } };
  const first = await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Start with north.')]), config);
  const [original] = readCapabilityExecutions(first.messages);
  assert.ok(original.messageId);
  const last = await graph.invoke(buildOrchestratorRunInput([
    ...compactionHistory(), new HumanMessage('Continue. Report both.'),
  ]), config);

  assert.equal(observe.inputs.length, 1);
  const [before, lookedUp, returned, reread] = act.inputs.slice(-4);
  const receipt = (input: BaseMessage[]) => {
    const message = input.filter(m => ToolMessage.isInstance(m) && m.name === 'query_agent_messages').at(-1);
    assert.ok(ToolMessage.isInstance(message));
    return message;
  };
  for (const input of [lookedUp, reread]) {
    const { records } = JSON.parse(receipt(input).text);
    assert.equal(records.length, 1);
    assert.equal(records[0].message_id, original.messageId);
    assert.ok(!('id' in records[0].delivery));
    assert.equal(records[0].delivery.text, code);
  }
  assert.equal(receipt(returned).tool_call_id, receipt(lookedUp).tool_call_id);
  assert.ok(!JSON.stringify([before, subagent.inputs.at(-1), returned, last.messages.filter(lane('supervisor'))]).includes(code));
  assert.deepEqual(last.messages.filter(lane('evidence')).map(m => m.text), [code, 'East checked.']);
  const saved = readCapabilityExecutions(last.messages).filter(row => row.messageId === original.messageId);
  assert.deepEqual(saved.map(row => row.result), [original.result]);
});
