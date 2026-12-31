import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { countTokensApproximately } from 'langchain';
import { readPublishedNotes } from '../../../packages/pet-agent/src/agent/messages/evidence';
import { visibleItems } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { buildReviewCommand, readPendingInterrupt } from '../../../packages/pet-agent/src/agent/orchestrator/interrupt';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { call, compactionHistory, complete, dispatch, fixture, Issuer, Script, type Effect as Issuance, type Step } from './queue-root-fixture';
import { parallelFixture, type Desk, type Effect, type FixtureOptions } from './parallel-fixture';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';

const goal = 'Issue north and east once each.';
const input = () => buildOrchestratorRunInput([new HumanMessage(goal)]);

function setup(options: Partial<FixtureOptions> = {}, after: Step[] = [complete('north', 'east'), new AIMessage('Done')]) {
  const fixture: FixtureOptions = { delayMs: 20, desks: ['north', 'east'], ...options };
  const checkpoint = new MemorySaver();
  const ledger: Effect[] = [];
  const config = { configurable: { thread_id: randomUUID(), registry: parallelFixture('parallel', ledger, fixture),
    ...(fixture.review && { reviewCapabilities: { humanReview: true, sessionAuthorization: false },
      globalReviewPolicy: { mode: 'require_authorization' } }),
  } };
  const add = fixture.desks.map(capability => ({ capability, objective: 'Issue ' + capability }));
  const act = new Script([call('update_plan', { add }), ids => new AIMessage({
    content: '', tool_calls: add.flatMap(task => dispatch(task.capability)(ids).tool_calls!),
  }), ...after]);
  const answer = new Script([call('plan_request', { goal }), call('continue')]);
  const open = () => createOrchestratorGraph({
    checkpoint, models: { answer, act, subagent: new Issuer() },
  });
  return { open, config, ledger, act, fixture };
}

function checkDeliveries(receipts: ReturnType<typeof readCapabilityExecutions>, ledger: Effect[]) {
  for (const effect of ledger) {
    if (!effect.code) continue;
    const receipt = receipts.find(r => r.execution.delegationId === effect.delegationId);
    assert.equal(receipt?.metadata.runId, effect.runId);
    assert.equal(receipt?.execution.capability, effect.desk);
    assert.ok(receipt?.result.delivery?.text.includes(effect.code));
  }
}

test('parallel Root returns both native Worker receipts to a single Supervisor boundary', async () => {
  const { open, ledger, config } = setup();
  const out = await open().invoke(input(), config);
  assert.deepEqual(ledger.map(l => l.desk).sort(), ['east', 'north']);
  const [a, b] = ledger;
  assert.notEqual(a.delegationId, b.delegationId);
  assert.ok(a.start < b.end && b.start < a.end);
  assert.equal(out.runIterationCount, 2);
  const receipts = readCapabilityExecutions(out.messages);
  checkDeliveries(receipts, ledger);
  assert.deepEqual(receipts.map(r => r.execution.capability).sort(), ['east', 'north']);
  assert.equal(out.runPendingDelegation, null);
  assert.equal(new Set(receipts.map(r => r.call.id)).size, 2);
});

function reviewed(review: Desk[], approved: Desk[]) {
  const scenario = setup({ review }, [complete(...approved), (): AIMessage => {
    const results = readCapabilityExecutions(scenario.act.inputs.at(-1)!);
    return new AIMessage(results.flatMap(r => r.result.delivery?.text.match(/WH-[A-F0-9]{8}/g) ?? []).join(' '));
  }]);
  return scenario;
}

// The scripted Issuer echoes the ToolMessage it received from the Worker.
function checkRefusal(receipts: ReturnType<typeof readCapabilityExecutions>, desk: Desk) {
  const receipt = receipts.find(r => r.execution.capability === desk);
  assert.ok(receipt?.result.delivery);
  const feedback = JSON.parse(receipt.result.delivery.text);
  assert.equal(feedback.source, 'human_reject');
  assert.equal(feedback.toolName, 'issue_' + desk);
  assert.equal(feedback.ok, false);
}

for (const denied of [undefined, 'north', 'east'] as const) {
  test(`one full form settles both Workers after rebuild (${denied ? 'reject ' + denied : 'approve both'})`, async () => {
    const desks: Desk[] = ['north', 'east'];
    const approved = desks.filter(desk => desk !== denied);
    const { open, ledger, config, act } = reviewed(desks, approved);
    await open().invoke(input(), config);
    const pending = readPendingInterrupt(await open().getState(config));
    assert.ok(pending);
    assert.equal(pending.payload.reviews.length, 2);
    assert.equal(ledger.length, 0);
    const decisions = pending.payload.reviews.map(({ id }) => ({
      reviewId: id, selectedOptionId: denied && id.includes('issue_' + denied + ':') ? 'reject' : 'approve',
    }));
    const command = buildReviewCommand(pending, { interruptId: pending.interruptId, value: { decisions } });
    const out = await open().invoke(command, config);
    assert.equal(new Set(out.runReviewAnswers).size, 2);
    assert.equal(readPendingInterrupt(await open().getState(config)), null);
    assert.equal(out.runPendingDelegation, null);
    const receipts = readCapabilityExecutions(out.messages);
    checkDeliveries(receipts, ledger);
    assert.deepEqual(receipts.map(r => r.execution.capability).sort(), ['east', 'north']);
    assert.deepEqual(ledger.map(l => l.desk).sort(), [...approved].sort());
    for (const effect of ledger) assert.ok(out.messages.at(-1)?.text.includes(effect.code!));
    assert.equal(act.inputs.length, 4);
    if (denied) checkRefusal(receipts, denied);
    assert.deepEqual(out.workQueue?.items.filter(i => i.status === 'completed').map(i => i.capability), approved);
  });
}

test('partial failure and bare continuation retain the first receipt and retry the incomplete work', async () => {
  const { open, ledger, config } = setup({ failOnce: 'east' }, [
    complete('north'), new AIMessage('Waiting for confirmation.'),
    dispatch('east'), complete('east'), new AIMessage('Done.'),
  ]);
  const first = await open().invoke(input(), config);
  assert.ok(first.workQueue);
  assert.deepEqual(Object.fromEntries(first.workQueue.items.map(item => [item.capability, item.status])),
    { north: 'completed', east: 'pending' });
  assert.equal(ledger.find(e => e.desk === 'east')?.status, 'failed');
  const out = await open().invoke(buildOrchestratorRunInput([new HumanMessage('继续')]), config);
  const receipts = readCapabilityExecutions(out.messages);
  checkDeliveries(receipts, ledger);
  assert.equal(receipts.length, 3);
  const east = receipts.find(r => r.execution.capability === 'east' && r.metadata.runId === first.runId)!;
  const retry = receipts.find(r => r.execution.capability === 'east' && r.metadata.runId === out.runId)!;
  assert.deepEqual(ledger.filter(e => e.status === 'issued').map(e => e.desk).sort(), ['east', 'north']);
  assert.equal(receipts.find(r => r.execution.capability === 'north')?.metadata.runId, first.runId);
  assert.equal(retry.execution.workItemId, east.execution.workItemId);
  assert.notEqual(retry.execution.delegationId, east.execution.delegationId);
  assert.notEqual(retry.messageId, east.messageId);
  assert.deepEqual(out.workQueue?.items.map(item => [item.id, item.status]),
    [[east.execution.workItemId, 'completed']]);
});

test('a finished sibling survives a rejection of the first proposal after a graph rebuild', async () => {
  const { open, ledger, config, act } = reviewed(['north'], ['east']);
  await open().invoke(input(), config);
  const paused = await open().getState(config);
  const pending = readPendingInterrupt(paused);
  assert.ok(pending);
  assert.deepEqual(ledger.map(e => e.desk), ['east']);
  const finished = readCapabilityExecutions(paused.values.messages);
  assert.deepEqual(finished.map(r => r.execution.capability), ['east']);
  assert.ok(finished[0].messageId);
  const response = { decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId: 'reject' }] };
  const command = buildReviewCommand(pending, { interruptId: pending.interruptId, value: response });
  const out = await open().invoke(command, config);
  const receipts = readCapabilityExecutions(out.messages);
  checkDeliveries(receipts, ledger);
  assert.deepEqual(receipts.map(r => r.execution.capability).sort(), ['east', 'north']);
  assert.equal(receipts.find(r => r.execution.capability === 'east')?.messageId, finished[0].messageId);
  assert.equal(new Set(receipts.map(r => r.messageId)).size, 2);
  for (const receipt of receipts) {
    const live = act.inputs[2].find(m => ToolMessage.isInstance(m) && m.tool_call_id === receipt.call.id);
    assert.ok(live);
    assert.equal(live.id, receipt.messageId);
    assert.equal(JSON.parse(live.text).message_id, receipt.messageId);
  }
  checkRefusal(receipts, 'north');
  assert.deepEqual(ledger.map(e => e.desk), ['east']);
  assert.ok(out.messages.at(-1)?.text.includes(ledger[0].code!));
  assert.equal(act.inputs.length, 4);
});

async function abortDuringEast({ open, config, ledger, fixture }: ReturnType<typeof setup>) {
  const abort = new AbortController();
  const start = buildOrchestratorRunInput([new HumanMessage('Issue once each: ' + fixture.desks.join(', '))]);
  const run = assert.rejects(open().invoke(start, { ...config, signal: abort.signal }));
  // A new graph must see every finished sibling while east is still running.
  const observer = open();
  const deadline = performance.now() + 4_000;
  try {
    while (true) {
      const { values } = await observer.getState(config);
      if (ledger.length === fixture.desks.length
        && readCapabilityExecutions(values.messages).length === fixture.desks.length - 1) break;
      assert.ok(performance.now() < deadline, 'missing sibling receipts');
      await delay(10);
    }
    assert.equal(ledger.find(e => e.desk === 'east')?.end, 0);
  } finally {
    abort.abort();
    await run;
  }
  assert.equal(ledger.find(e => e.desk === 'north')?.status, 'issued');
  assert.equal(ledger.find(e => e.desk === 'east')?.status, 'aborted');
  delete fixture.slow;
  return start;
}

test('control without explicit Stop can still resume the underlying graph with one branch in flight', async () => {
  const scenario = setup({ slow: 'east' });
  const { open, config, ledger } = scenario;
  const start = await abortDuringEast(scenario);
  const out = await open().invoke(null, config);
  assert.equal(out.runId, start.runId);
  assert.equal(out.runIterationCount, 2);
  assert.deepEqual(ledger.filter(e => e.status === 'issued').map(e => e.desk).sort(), ['east', 'north']);
  assert.equal(ledger.length, 3);
  const eastAttempts = ledger.filter(e => e.desk === 'east');
  assert.deepEqual(eastAttempts.map(e => e.status), ['aborted', 'issued']);
  assert.equal(eastAttempts[0].delegationId, eastAttempts[1].delegationId);
  const receipts = readCapabilityExecutions(out.messages);
  checkDeliveries(receipts, ledger);
  assert.deepEqual(receipts.map(r => r.execution.capability).sort(), ['east', 'north']);
});

for (const mode of ['invoke', 'stream'] as const) {
  test(`fresh ${mode} after abort carries both completed branches once and honors cancellation`, async () => {
    const scenario = setup({ desks: ['north', 'east', 'south'], slow: 'east' }, [new AIMessage('Done')]);
    const { open, config, ledger, act } = scenario;
    const start = await abortDuringEast(scenario);
    if (mode === 'stream') await open().endRun(config);
    const turn = buildOrchestratorRunInput([new HumanMessage('Cancel east. Report the other receipts.')]);
    if (mode === 'invoke') await open().invoke(turn, config);
    else {
      const run = await open().stream(turn, {
        ...config, streamMode: ['updates', 'values', 'tools', 'custom', 'messages'], subgraphs: true,
      });
      for await (const _ of run) { /* drain */ }
    }
    const final = (await open().getState(config)).values;
    assert.equal(final.runId, turn.runId);
    for (const messages of [act.inputs[2], final.messages]) {
      const receipts = readCapabilityExecutions(messages);
      assert.deepEqual(receipts.map(r => r.execution.capability).sort(), ['north', 'south']);
      assert.ok(receipts.every(r => r.metadata.runId === start.runId));
      checkDeliveries(receipts, ledger);
    }
    assert.equal(ledger.length, 3);
  });
}

test('parallel receipts stay complete in the current run and a smaller historical query can recover them later', async () => {
  const ledger: Issuance[] = [];
  const registry = fixture('lookup', ledger, false, false, ' normal.'.repeat(2000));
  // Each branch can read its own receipt in full. Both together exceed the window.
  class Worker extends Issuer {
    bindTools() { return this; }
    async _generate(messages: BaseMessage[]) {
      const message = ToolMessage.isInstance(messages.at(-1)) ? new AIMessage('Issued.')
        : new AIMessage({ content: 'Issuing a west ticket.', tool_calls: call('issue_west').tool_calls });
      return { generations: [{ message, text: message.text }] };
    }
  }
  const answer = new Script([
    call('plan_request', { goal: 'Issue two west tickets.' }), call('plan_request', { goal: 'Check both.' }),
  ]);
  const add = ['First ticket', 'Second ticket'].map(objective => ({ capability: 'west', objective }));
  const act: Script = new Script([
    call('update_plan', { add }),
    () => new AIMessage({ content: '', tool_calls: visibleItems(act.inputs.at(-1)!).map(({ id }, i) =>
      ({ name: 'delegate_capability', id: 'dispatch-' + i, args: { item: id } })) }),
    new AIMessage('Issued.'),
    call('query_agent_messages', { kind: 'progress', detail: 'full' }),
    call('query_agent_messages', { kind: 'progress' }), new AIMessage('Done.'),
  ]);
  const graph = createOrchestratorGraph({ checkpoint: new MemorySaver(), models: {
    act, answer, subagent: new Worker(), observe: new Script([new AIMessage('Two west tickets issued.')]),
  }, contextWindowTokens: 8192, generationReserveTokens: 1024 });
  const config = { configurable: { thread_id: randomUUID(), registry } };
  const first = await graph.invoke(buildOrchestratorRunInput([new HumanMessage('Issue two west tickets.')]), config);
  assert.equal(ledger.length, 2);
  const direct = act.inputs.at(-1)!;
  const notes = readPublishedNotes(direct);
  assert.equal(notes.length, 2);
  assert.deepEqual(notes, readPublishedNotes(first.messages));
  assert.ok(countTokensApproximately(direct) > 8192 - 1024);
  const offset = act.inputs.length;
  await graph.invoke(buildOrchestratorRunInput([...compactionHistory(), new HumanMessage('Check both.')]), config);
  assert.equal(ledger.length, 2);
  assert.deepEqual(readPublishedNotes(act.inputs[offset]), []);
  assert.ok(act.inputs.slice(offset).every(messages => countTokensApproximately(messages) < 8192 - 1024));
  const replies = act.inputs.at(-1)!.filter(m => ToolMessage.isInstance(m) && m.name === 'query_agent_messages');
  assert.equal(replies.length, 2);
  assert.ok(ToolMessage.isInstance(replies[0]) && replies[0].status === 'error');
  const records = JSON.parse(replies[1].text).records;
  assert.equal(records.length, 2);
  assert.equal(new Set(records.map((row: { message_id: string }) => row.message_id)).size, 2);
  for (const entry of ledger) {
    const note = records.find((r: { scope: { delegationId: string } }) => r.scope.delegationId === entry.delegationId);
    assert.equal(note.kind, 'progress');
    assert.ok(note.results[0].content.includes(entry.code));
  }
});
