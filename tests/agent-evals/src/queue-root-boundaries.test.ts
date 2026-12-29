import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { getAgentMessageRunId, queryAgentMessages } from '../../../packages/pet-agent/src/agent/messages';
import { isContextCompactionMessage } from '../../../packages/pet-agent/src/agent/orchestrator/contextCompaction';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { buildReviewCommand, readPendingInterrupt } from '../../../packages/pet-agent/src/agent/orchestrator/interrupt';
import { readReplyDeliverables } from '../../../packages/pet-agent/src/agent/orchestrator/replyDeliverables';
import { ORCHESTRATOR_MAX_ITERATIONS } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/constants';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput, type OrchestratorStateType } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { call, compactionHistory, complete, dispatch, fixture, Issuer, Script, type Effect, type Step } from './queue-root-fixture';
import { inspect } from './queue-root-sessions';

const goal = 'Issue one receipt each for north and east.';
const desks = ['north', 'east'];
const batch = (...calls: AIMessage[]) => new AIMessage({
  content: '', tool_calls: calls.flatMap(message => message.tool_calls!),
});
const input = () => buildOrchestratorRunInput([new HumanMessage(goal)]);

function thread(replies: Step[], review = false) {
  const ledger: Effect[] = [];
  const checkpoint = new MemorySaver();
  const config = { configurable: { thread_id: randomUUID(), registry: fixture('boundary', ledger, review, true),
    ...(review && { reviewCapabilities: { humanReview: true, sessionAuthorization: false },
      globalReviewPolicy: { mode: 'require_authorization' } }),
  } };
  const add = desks.map(capability => ({ capability, objective: 'Issue ' + capability }));
  const act = new Script([call('update_plan', { add }), ...replies]);
  const answer = new Script([call('plan_request', { goal }), call('continue')]);
  const open = () => createOrchestratorGraph({
    checkpoint, contextWindowTokens: 12_000,
    models: { act, answer, subagent: new Issuer(), observe: new Script([new AIMessage('Old conversation.')]) },
  });
  return { open, config, checkpoint, ledger, act };
}

test('one checklist survives a related request and a change of goal without reissuing receipts', async () => {
  const { open, config, checkpoint, ledger } = thread([dispatch('north'), new AIMessage('East on hold.')]);
  const initial = await open().invoke(input(), config);
  const [north, east] = initial.runSupervisorState.plan;
  assert.notEqual(north.id, east.id);
  // Each new turn starts with fresh models and runner. Only Root restores the list.
  const turn = (request: string, route: AIMessage, act: Script) => createOrchestratorGraph({
    checkpoint,
    models: { act, answer: new Script([route]), subagent: new Issuer() },
  }).invoke(buildOrchestratorRunInput([new HumanMessage(request)]), config);

  const west = { capability: 'west', objective: 'Issue west' };
  const detour = 'Issue west for the same shipment first. Leave east on hold.';
  const added = await turn(detour, call('delegate_once', { objective: detour }), new Script([
    call('update_plan', { add: [west] }), dispatch('west'),
    complete('west'), new AIMessage('West issued.'),
  ]));
  const issued = { ...west, id: added.runSupervisorState.plan[2].id, status: 'completed' };
  assert.deepEqual(added.runSupervisorState.plan, [north, east, issued]);
  assert.deepEqual(readReplyDeliverables(added.messages.at(-1)), [{ uri: 'artifact://test/west/1' }]);

  // The reply can quote only codes present in the actual Supervisor input.
  class Reporter extends Script {
    override async _generate(messages: BaseMessage[]) {
      const result = await super._generate(messages);
      if (result.generations[0].message.tool_calls?.length) return result;
      const text = [...new Set(messages.flatMap(m => m.text.match(/WH-[0-9A-F]{8}/g) ?? []))].join(' ');
      return { generations: [{ message: new AIMessage(text), text }] };
    }
  }
  const revised = 'Cancel east. Issue south instead and report all three codes for north, west and south.';
  const south = { capability: 'south', objective: 'Issue south' };
  const done = await turn(revised, call('continue', { goal: revised }), new Reporter([
    call('update_plan', { complete: [north.id], remove: [east.id], add: [south] }),
    dispatch('south'), complete('south'), new AIMessage(''),
  ]));
  const replacement = done.runSupervisorState.plan[2].id;
  assert.notEqual(replacement, issued.id);
  assert.equal(done.runSupervisorState.idPrefix, initial.runSupervisorState.idPrefix);
  assert.equal(done.runSupervisorState.runId, done.runId);
  assert.deepEqual(done.runSupervisorState.plan, [
    { ...north, status: 'completed' }, { ...east, status: 'superseded' },
    { ...south, id: replacement, status: 'completed' },
  ]);
  assert.deepEqual(ledger.map(e => [e.runId, e.desk]), [
    [initial.runId, 'north'], [added.runId, 'west'], [done.runId, 'south'],
  ]);
  assert.deepEqual(readCapabilityExecutions(done.messages).map(r => [r.execution.workItemId, r.metadata.runId]), [
    [north.id, initial.runId], [issued.id, added.runId], [replacement, done.runId],
  ]);
  const goals = queryAgentMessages(done.messages).goals('all').select().messages;
  assert.deepEqual(goals.map(m => [getAgentMessageRunId(m), m.text]), [
    [initial.runId, goal], [added.runId, detour], [done.runId, revised],
  ]);
  assert.deepEqual(new Set(done.messages.at(-1)!.text.split(' ')), new Set(ledger.map(e => e.code)));
  assert.deepEqual(readReplyDeliverables(done.messages.at(-1)), [{ uri: 'artifact://test/south/1' }]);
});

for (const update of [false, true]) {
  test(update ? 'an edit mixed with delegation leaves no partial effect'
    : 'a pure delegation batch returns both original calls and attachments without checking off either item', async () => {
    const calls: string[] = [];
    const { open, config, ledger } = thread([
      ids => {
        const request = batch(
          update ? call('update_plan', { remove: [ids.north] }) : dispatch('north')(ids),
          dispatch('east')(ids),
        );
        calls.push(...request.tool_calls!.map(c => c.id!));
        return request;
      },
      new AIMessage('Stop here.'),
    ]);
    const out = await open().invoke(input(), config);
    const records = readCapabilityExecutions(out.messages);
    assert.deepEqual(ledger.map(e => e.desk).sort(), update ? [] : ['east', 'north']);
    assert.deepEqual(records.map(e => e.call.id).sort(), update ? [] : calls.sort());
    for (const { execution, result } of records) {
      const effect = ledger.find(e => e.delegationId === execution.delegationId);
      assert.ok(effect?.code && result.delivery?.text.includes(effect.code));
      assert.equal(execution.capability, effect.desk);
    }
    assert.deepEqual(readReplyDeliverables(out.messages.at(-1)).map(d => d.uri).sort(),
      update ? [] : ['artifact://test/east/1', 'artifact://test/north/1']);
    assert.deepEqual(out.runSupervisorState.plan.map(i => i.status), ['pending', 'pending']);
    const errors = out.messages.filter(ToolMessage.isInstance).filter(m => m.status === 'error');
    assert.deepEqual(errors.map(m => m.tool_call_id).sort(), update ? calls.sort() : []);
    assert.equal(out.runPendingDelegation, null);
  });
}

test('parallel receipts cannot prove ownership if one item is missing from the Root queue', async () => {
  const { open, config, checkpoint } = thread([
    ids => batch(dispatch('north')(ids), dispatch('east')(ids)), new AIMessage('Stop here.'),
  ]);
  const out = await open().invoke(input(), config);
  const check = () => inspect(checkpoint, config.configurable.thread_id, out.runId);
  assert.deepEqual((await check()).errors, []);

  // Remove only Root's evidence, leaving both Send inputs and receipts intact.
  const list = checkpoint.list.bind(checkpoint);
  checkpoint.list = async function* (...args) {
    for await (const tuple of list(...args)) {
      const root = tuple.checkpoint.channel_values as Partial<OrchestratorStateType>;
      const state = root.runSupervisorState;
      if (state) state.plan = state.plan.filter(i => i.capability !== 'east');
      yield tuple;
    }
  };
  const { errors, records } = await check();
  assert.equal(records.length, 2);
  assert.deepEqual(errors, ['ownership']);
});

for (const decision of ['approve', 'reject', 'respond', 'stop'] as const) {
  test(`${decision} resolves the selected item across a graph restart`, async () => {
    const approved = decision === 'approve';
    const { open, config, ledger, act } = thread([
      dispatch('east'), ...(approved ? [complete('east')] : []), new AIMessage('Stop here.'),
    ], true);
    await open().invoke(input(), config);
    const paused = await open().getState(config);
    const pending = readPendingInterrupt(paused);
    assert.ok(pending);
    const east = paused.values.runSupervisorState.plan[1];
    const handoff = paused.values.runPendingDelegation;
    assert.equal(handoff.item.id, east.id);
    assert.equal(ledger.length, 0);
    if (decision === 'stop') {
      await open().endRun(config);
      const closed = await open().getState(config);
      assert.equal(readPendingInterrupt(closed), null);
      assert.deepEqual(closed.next, []);
      assert.equal(closed.values.runPendingDelegation, null);
      assert.deepEqual(closed.values.runSupervisorState.plan, paused.values.runSupervisorState.plan);
      assert.deepEqual(readCapabilityExecutions(closed.values.messages), []);
      assert.deepEqual(ledger, []);
      assert.equal(act.inputs.length, 2);
      return;
    }
    const direction = randomUUID();
    const out = await open().invoke(buildReviewCommand(pending, {
      interruptId: pending.interruptId, value: { decisions: [{
        reviewId: pending.payload.reviews[0].id, selectedOptionId: decision,
        ...(decision === 'respond' && { input: { message: direction } }),
      }] },
    }), config);
    assert.equal(readPendingInterrupt(await open().getState(config)), null);
    assert.equal(out.runPendingDelegation, null);
    const receipts = readCapabilityExecutions(out.messages);
    assert.deepEqual(receipts.map(r => r.execution.workItemId), [east.id]);
    assert.equal(receipts[0].call.id, handoff.toolCallId);
    assert.deepEqual(ledger.map(e => e.desk), approved ? ['east'] : []);
    assert.equal(out.runSupervisorState.plan[1].status, approved ? 'completed' : 'pending');
    assert.equal(receipts[0].result.status, 'returned');
    assert.equal(act.inputs.length, approved ? 4 : 3);
    assert.deepEqual(readReplyDeliverables(out.messages.at(-1)),
      approved ? [{ uri: 'artifact://test/east/1' }] : []);
    if (approved) {
      assert.ok(receipts[0].result.delivery?.text.includes(ledger[0].code!));
    } else {
      // The scripted Issuer reports the feedback from its own tool call.
      const feedback = JSON.parse(receipts[0].result.delivery!.text);
      assert.equal(feedback.source, 'human_' + decision);
      if (decision === 'respond') assert.equal(feedback.reason, direction);
      assert.deepEqual(receipts[0].result.deliverables ?? [], []);
    }
  });
}

test('a new order at the same desk cannot claim a previous attachment after rejection', async () => {
  const { open, config, ledger, checkpoint } = thread([
    dispatch('east'), complete('east'), new AIMessage('First receipt issued.'),
  ], true);
  await open().invoke(input(), config);
  const answer = async (selectedOptionId: string, graph = open()) => {
    const pending = readPendingInterrupt(await graph.getState(config));
    assert.ok(pending);
    return graph.invoke(buildReviewCommand(pending, { interruptId: pending.interruptId,
      value: { decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId }] },
    }), config);
  };
  const first = await answer('approve');
  assert.deepEqual(readReplyDeliverables(first.messages.at(-1)), [{ uri: 'artifact://test/east/1' }]);
  const order = 'Issue a separate east receipt.';
  const second = createOrchestratorGraph({
    checkpoint,
    models: { subagent: new Issuer(), answer: new Script([call('plan_request', { goal: order })]),
      act: new Script([call('update_plan', { add: [{ capability: 'east', objective: order }] }),
        dispatch('east'), new AIMessage('Second order declined.')]) },
  });
  await second.invoke(buildOrchestratorRunInput([new HumanMessage(order)]), config);
  const declined = await answer('reject', second);
  assert.equal(ledger.length, 1);
  const receipt = readCapabilityExecutions(declined.messages).at(-1)!;
  assert.equal(receipt.metadata.runId, declined.runId);
  assert.deepEqual(receipt.result.deliverables ?? [], []);
  assert.deepEqual(readReplyDeliverables(declined.messages.at(-1)), []);
});

test('budget stop can resume from a summary without replaying work or an old attachment', async () => {
  const { open, config, ledger, act } = thread([
    dispatch('north'), dispatch('east'), new AIMessage('Reached the limit.'),
    complete('north'), new AIMessage('Recorded.'),
  ]);
  const stopped = await open().invoke({ ...input(), runIterationCount: ORCHESTRATOR_MAX_ITERATIONS - 1 }, config);
  assert.equal(stopped.runIterationCount, ORCHESTRATOR_MAX_ITERATIONS);
  assert.equal(stopped.runPendingDelegation, null);
  assert.deepEqual(stopped.runSupervisorState.plan.map(item => item.status), ['pending', 'pending']);
  const saved = await open().getState(config);
  const receipts = readCapabilityExecutions(saved.values.messages);
  assert.equal(receipts.length, 1);
  assert.deepEqual(receipts[0].result.deliverables, [{ uri: 'artifact://test/north/1' }]);
  const next = await open().invoke(buildOrchestratorRunInput([
    ...compactionHistory(), new HumanMessage('Record the previous delivery. Keep east on hold.'),
  ]), config);
  assert.notEqual(next.runId, stopped.runId);
  assert.ok(next.messages.some(isContextCompactionMessage));
  assert.deepEqual(readCapabilityExecutions(next.messages).map(r => r.result), [receipts[0].result]);
  assert.deepEqual(readCapabilityExecutions(act.inputs.at(-1)!), []);
  assert.deepEqual(next.runSupervisorState.plan.map(item => item.status), ['completed', 'pending']);
  assert.deepEqual(ledger.map(e => e.desk), ['north']);
  assert.deepEqual(readReplyDeliverables(next.messages.at(-1)), []);
});
