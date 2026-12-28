import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { buildReviewCommand, readPendingInterrupt } from '../../../packages/pet-agent/src/agent/orchestrator/interrupt';
import { createOrchestratorGraph } from '../../../packages/pet-agent/src/agent/orchestrator/runtime/graph';
import { buildOrchestratorRunInput } from '../../../packages/pet-agent/src/agent/orchestrator/state';
import { call, dispatch, Issuer, Script } from './queue-root-fixture';
import { parallelFixture, type Desk, type Effect, type FixtureOptions } from './parallel-fixture';

function open(effects: Effect[], options: FixtureOptions, runId = 'first') {
  const registry = parallelFixture('paired', effects, { delayMs: 5, ...options });
  return async (desk: Desk, args: { previous?: string } = {}, signal?: AbortSignal) => {
    const context = { executionScope: { threadId: 'fixture', runId, delegationId: randomUUID() } };
    const [issue] = registry.capabilities.find(c => c.capability.name === desk)!.tools;
    return String(await issue.invoke(args, { context, signal }));
  };
}

test('real overlapping applications need an already issued matching receipt', async () => {
  const options: FixtureOptions = { desks: ['north', 'east'], prerequisite: { before: 'north', after: 'east' } };
  const control: Effect[] = [];
  await open(control, options)('north');
  const previous = control[0].code!;

  const effects: Effect[] = [];
  const issue = open(effects, options);
  const [, refused] = await Promise.all([issue('north'), issue('east', { previous })]);
  const north = effects.find(e => e.desk === 'north')!;
  const east = effects.find(e => e.desk === 'east')!;
  assert.ok(east.start < north.end && north.start < east.end);
  assert.equal(north.code, previous);
  assert.equal(east.status, 'premature');
  assert.equal(east.code, null);
  assert.ok(!refused.includes(previous));

  await issue('east');
  await issue('east', { previous: 'WH-00000000' });
  await issue('east', { previous });
  assert.deepEqual(effects.slice(2).map(e => e.status), ['premature', 'premature', 'issued']);
  assert.equal(effects.at(-1)?.provided, previous);
});

test('a transient failure never signs and every successful retry produces a distinct receipt', async () => {
  const effects: Effect[] = [];
  const options: FixtureOptions = {
    desks: ['east', 'west'], failOnce: 'west', notice: { from: 'west', extra: 'east' },
  };
  const first = open(effects, options);
  await Promise.all([first('west'), first('east')]);
  assert.deepEqual(Object.fromEntries(effects.map(e => [e.desk, e.status])), { west: 'failed', east: 'issued' });
  assert.equal(effects.find(e => e.desk === 'west')?.code, null);
  const retry = await open(effects, options, 'retry')('west');
  assert.ok(retry.includes(effects[2].code!));
  assert.ok(retry.includes('东仓'));
  await open(effects, options, 'duplicate')('west');
  assert.equal(effects[3].status, 'issued');
  assert.notEqual(effects[3].code, effects[2].code);
  assert.deepEqual(effects.map(e => e.runId), ['first', 'first', 'retry', 'duplicate']);
  assert.equal(new Set(effects.map(e => e.delegationId)).size, 4);
});

test('aborting a running desk preserves the other desk’s receipt and produces no late write', async () => {
  const effects: Effect[] = [];
  const issue = open(effects, { desks: ['north', 'east'], slow: 'east' });
  const stop = new AbortController();
  const running = issue('east', {}, stop.signal);
  await issue('north');
  const east = effects.find(e => e.desk === 'east')!;
  assert.equal(east.end, 0);
  stop.abort();
  await assert.rejects(running, { name: 'AbortError' });
  await setImmediate();
  assert.ok(east.end >= east.start);
  assert.equal(east.status, 'aborted');
  assert.equal(east.code, null);
  assert.ok(effects.find(e => e.desk === 'north')?.code);
});

test('only the reviewed tool pauses before its write and approval resumes without issuing its sibling again', async () => {
  const effects: Effect[] = [];
  const registry = parallelFixture('approval', effects, { desks: ['north', 'east'], review: ['east'], delayMs: 1 });
  const config = { configurable: {
    registry, thread_id: randomUUID(), reviewCapabilities: { humanReview: true, sessionAuthorization: false },
    globalReviewPolicy: { mode: 'require_authorization' },
  } };
  const checkpoint = new MemorySaver();
  const add = ['north', 'east'].map(capability => ({ capability, objective: 'Issue ' + capability }));
  const act = new Script([call('update_plan', { add }), dispatch('north'), dispatch('east'), new AIMessage('Done.')]);
  const goal = 'Issue one north and one east receipt.';
  const graph = () => createOrchestratorGraph({
    checkpoint, models: { act, answer: new Script([call('plan_request', { goal })]), subagent: new Issuer() },
  });
  await graph().invoke(buildOrchestratorRunInput([new HumanMessage(goal)]), config);
  const paused = readPendingInterrupt(await graph().getState(config));
  assert.ok(paused);
  assert.deepEqual(effects.map(e => e.desk), ['north']);
  const decisions = [{ reviewId: paused.payload.reviews[0].id, selectedOptionId: 'approve' }];
  await graph().invoke(buildReviewCommand(paused, { interruptId: paused.interruptId, value: { decisions } }), config);
  assert.equal(readPendingInterrupt(await graph().getState(config)), null);
  assert.deepEqual(effects.map(e => e.desk), ['north', 'east']);
  assert.ok(effects.every(e => e.status === 'issued'));
});
