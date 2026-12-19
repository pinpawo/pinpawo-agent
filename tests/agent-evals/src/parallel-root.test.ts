import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { Command, MemorySaver } from '@langchain/langgraph';
import { readCapabilityExecutions } from '../../../packages/pet-agent/src/agent/orchestrator/executionMessages';
import { readPendingInterrupt } from '../../../packages/pet-agent/src/agent/orchestrator/interrupt';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { call, complete, dispatch, Issuer, Script, type Step } from './queue-root-fixture';
import { parallelFixture, type Effect, type FixtureOptions } from './parallel-fixture';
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

for (const second of ['approve', 'reject', 'cancel']) {
  test(`both reviews pause together and resume after rebuild with east ${second}`, async () => {
    const { open, ledger, config, act } = setup({ review: ['north', 'east'] });
    await open().invoke(input(), config);
    const snapshot = await open().getState(config);
    const reviews = snapshot.tasks.map(t => readPendingInterrupt({ tasks: [t] })).filter(t => t !== null);
    assert.equal(reviews.length, 2);
    assert.equal(ledger.length, 0);
    const resume = Object.fromEntries(reviews.map(pending => {
      const decision = pending.payload.reviews[0].id.includes('issue_east:') ? second : 'approve';
      return [pending.interruptId, decision === 'cancel' ? { action: 'cancel' } : {
        decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId: decision }],
      }];
    }));
    const out = await open().invoke(new Command({ resume }), config);
    assert.equal(readPendingInterrupt(await open().getState(config)), null);
    assert.equal(out.runPendingDelegation, null);
    const receipts = readCapabilityExecutions(out.messages);
    checkDeliveries(receipts, ledger);
    assert.deepEqual(receipts.map(r => r.execution.capability).sort(), ['east', 'north']);
    const east = receipts.find(r => r.execution.capability === 'east')!;
    assert.equal(east.result.reviewDecision, second === 'approve' ? undefined : second);
    assert.deepEqual(ledger.map(l => l.desk).sort(), second === 'approve' ? ['east', 'north'] : ['north']);
    assert.equal(act.inputs.length, second === 'approve' ? 4 : 2);
    if (second !== 'approve') assert.ok(out.messages.at(-1)?.text.includes(ledger[0].code!));
  });
}

test('partial failure and bare continuation retain the first receipt and retry the incomplete work', async () => {
  const { open, ledger, config } = setup({ failOnce: 'east' }, [
    complete('north'), new AIMessage('Waiting for confirmation.'),
    dispatch('east'), complete('east'), new AIMessage('Done.'),
  ]);
  const first = await open().invoke(input(), config);
  assert.deepEqual(Object.fromEntries(first.runSupervisorState.plan.map(item => [item.capability, item.status])),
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
  assert.deepEqual(out.runSupervisorState.plan.map(item => item.status), ['completed', 'completed']);
});

test('a finished sibling survives a rejection of the first proposal after a graph rebuild', async () => {
  const { open, ledger, config, act } = setup({ review: ['north'] });
  await open().invoke(input(), config);
  const pending = readPendingInterrupt(await open().getState(config));
  assert.ok(pending);
  assert.deepEqual(ledger.map(e => e.desk), ['east']);
  const response = { decisions: [{ reviewId: pending.payload.reviews[0].id, selectedOptionId: 'reject' }] };
  const out = await open().invoke(new Command({ resume: { [pending.interruptId]: response } }), config);
  const receipts = readCapabilityExecutions(out.messages);
  checkDeliveries(receipts, ledger);
  assert.deepEqual(receipts.map(r => r.execution.capability).sort(), ['east', 'north']);
  assert.equal(receipts.find(r => r.execution.capability === 'north')?.result.reviewDecision, 'reject');
  assert.deepEqual(ledger.map(e => e.desk), ['east']);
  assert.ok(out.messages.at(-1)?.text.includes(ledger[0].code!));
  assert.equal(act.inputs.length, 2);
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

test('abort with one tool in flight resumes only that branch from the same checkpoint', async () => {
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
