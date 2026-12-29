import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { AIMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import {
  applySessionSnapshot, buildAgentEventEnvelope, parseAgentServerMessage, parseAgentSessionSnapshot,
  reduceSession, type AgentRuntimeEvent, type AgentSession,
} from '@pinpawo/agent-session';
import type { AgentChannelSetup } from '../../../services/host/src/agent/agentChannel';
import { HostGraphService, type InterruptResume } from '../../../services/host/src/agent/agentGraphService';
import { runAgentSessionTurn } from '../../../services/host/src/agent/chatSessionAdapter';
import { buildHostRuntimeConfig } from '../../../services/host/src/config/runtimeConfig';
import { buildHostSessionSnapshot } from '../../../services/host/src/conversation/agentSessionSnapshot';
import { projectPendingInterrupt } from '../../../services/host/src/conversation/pendingInterruptProjection';
import { readTuiCheckpointMessages } from '../../../services/host/src/conversation/transcriptProjection';
import { createTestModelServerDeps } from '../../../services/host/src/testing/modelProfiles';
import { ToolOperationTracker } from '../../../services/host/src/toolOperationTracker';
import { parallelFixture, type Desk, type Effect } from './parallel-fixture';
import { call, complete, dispatch, Issuer, Script } from './queue-root-fixture';

// Compare the two real V5 inputs before a completion refresh can hide missing or extra events.
function session(answer: Script, act: Script, review: Desk[] = []) {
  const sessionId = randomUUID();
  const effects: Effect[] = [];
  const graphService = new HostGraphService();
  const setup: AgentChannelSetup = {
    graphConfig: { checkpoint: new MemorySaver(), models: { answer, act, subagent: new Issuer() } },
    registry: parallelFixture(sessionId, effects, { desks: ['north', 'east'], review, delayMs: 1 }),
    input: { threadId: sessionId, messages: [], globalReviewPolicy: { mode: 'require_authorization' } },
    interfaceContext: { kind: 'tui', threadId: sessionId, capabilities: { humanReview: true, sessionAuthorization: false } },
  };
  const empty: AgentSession = { sessionId, kind: 'chat', timeline: [], activeRun: null, pendingInterrupt: null };
  let live = empty;
  let reloaded = empty;
  const published = new Set<string>();
  return async (input: string | InterruptResume) => {
    const requestId = randomUUID();
    const operations = new ToolOperationTracker(requestId);
    const events: AgentRuntimeEvent[] = [];
    const emitEvent = (event: AgentRuntimeEvent) => {
      const parsed = parseAgentServerMessage(JSON.stringify(buildAgentEventEnvelope(event)));
      assert.ok(parsed?.type === 'event', event.type);
      // The reducer upserts by message ID. CLI counters see every event, including repeats on resume.
      if (event.type === 'message.tool_calls' || event.type === 'tool_call.settled') {
        const ids = event.type === 'message.tool_calls' ? event.toolCalls.map(c => c.id) : [event.callId];
        for (const id of ids) {
          const key = JSON.stringify([event.type, event.messageId, id]);
          assert.ok(!published.has(key), key);
          published.add(key);
        }
      }
      events.push(parsed.event);
      const update = { type: 'runtime.event' as const, event: parsed.event };
      live = reduceSession(live, update, { observedAt: 1000 });
      reloaded = reduceSession(reloaded, update, { observedAt: 1000 });
    };
    emitEvent({ type: 'run.started', initiator: 'client', requestId,
      ...(typeof input === 'string' && { input: { role: 'user', text: input } }) });
    const outcome = await runAgentSessionTurn({
      setup, graphService, isCurrent: () => true, emitEvent,
      projectToolEvent: event => operations.accept(event),
      acceptDelegationOperations: entries => operations.overlayOperations(entries),
      request: typeof input === 'string' ? { kind: 'user_message', requestId, message: input }
        : { kind: 'resume', requestId, resume: input },
    });
    const saved = await graphService.readThreadState(setup);
    const snapshot = buildHostSessionSnapshot({
      sessionId, kind: 'chat', messages: readTuiCheckpointMessages(saved.messages), currentPlan: saved.currentPlan,
      pendingInterrupt: saved.pendingInterrupt && { pendingInterrupt: projectPendingInterrupt(saved.pendingInterrupt) },
      deps: { ...createTestModelServerDeps(), runtimeConfig: buildHostRuntimeConfig(process.cwd()) },
    });
    const parsed = parseAgentSessionSnapshot(JSON.parse(JSON.stringify(snapshot)));
    assert.equal(parsed?.version, 5);
    const resumed = reloaded;
    reloaded = applySessionSnapshot(empty, parsed);
    return { events, live, resumed, reloaded, outcome, effects: [...effects] };
  };
}

// Worker progress is transient. Concurrent branches can return in a different order from the checkpoint.
function calls(session: AgentSession) {
  return session.timeline.flatMap(entry => entry.type === 'message'
    ? entry.toolCalls?.map(call => ({ messageId: entry.id, text: entry.text, ...call })) ?? [] : []);
}

function facts(session: AgentSession) {
  return {
    calls: calls(session).sort((a, b) => a.messageId.localeCompare(b.messageId) || a.id.localeCompare(b.id)),
    messages: session.timeline.flatMap(entry => entry.type === 'message'
      && (entry.role === 'user' || entry.role === 'assistant') && !entry.toolCalls?.length
      ? [{ role: entry.role, text: entry.text, references: entry.resultReferences ?? [], files: entry.deliverables ?? [] }] : []),
    pending: session.pendingInterrupt, plan: session.currentPlan ?? null, active: session.activeRun,
  };
}

type Turn = Awaited<ReturnType<ReturnType<typeof session>>>;
function assertProjection(turn: Turn) {
  assert.deepEqual(facts(turn.live), facts(turn.reloaded));
  assert.deepEqual(facts(turn.resumed), facts(turn.reloaded));
}

function decide(turn: Turn, selectedOptionId: 'approve' | 'reject') {
  assert.ok(turn.outcome.status === 'waiting');
  const { interruptId, payload } = turn.outcome.pendingInterrupt;
  const decisions = payload.reviews.map(({ id }) => ({ reviewId: id, selectedOptionId }));
  return { interruptId, value: { decisions } };
}

const plan = (...desks: string[]) => call('update_plan', {
  add: desks.map(capability => ({ capability, objective: 'Issue ' + capability })),
});
const both = (ids: Record<string, string>) => new AIMessage({
  content: '', tool_calls: ['north', 'east'].flatMap(desk => dispatch(desk)(ids).tool_calls!),
});

test('a failed Entry route followed by a direct answer is visible once, without replaying previous turns', async () => {
  const attempt = new AIMessage({ content: 'Checking.', tool_calls: call('continue').tool_calls });
  const run = session(new Script([new AIMessage('First.'), attempt, new AIMessage('Second.')]), new Script([]));
  assertProjection(await run('First'));
  const turn = await run('Second');
  assert.deepEqual(calls(turn.reloaded).map(c => [c.name, c.status]), [['continue', 'failed']]);
  assertProjection(turn);
});

test('Entry publishes only the accepted handoff, including explicit goals and both continuation forms', async () => {
  const run = session(
    new Script([call('continue'), call('plan_request', { goal: 'Issue' }),
      call('continue'), call('continue', { goal: 'Revised' })]),
    new Script([plan('north'), dispatch('north'), new AIMessage('Paused.'), new AIMessage('Paused again.'),
      complete('north'), new AIMessage('Done.')]),
  );
  for (const [input, route] of [['Issue', 'plan_request'], ['Continue', 'continue'], ['Revise', 'continue']]) {
    const turn = await run(input);
    const published = turn.events.flatMap(e => e.type === 'message.tool_calls' ? e.toolCalls.map(c => c.name) : []);
    assert.deepEqual(published, input === 'Issue' ? [route, 'delegate_capability'] : [route]);
    assertProjection(turn);
  }
});

test('delegate_once and a single delegation survive review and settle on their original messages', async () => {
  const run = session(new Script([call('delegate_once', { objective: 'Issue' })]),
    new Script([plan('north'), dispatch('north'), complete('north'), new AIMessage('Done.')]), ['north']);
  const turn = await run('Issue');
  assert.deepEqual(calls(turn.reloaded).map(c => [c.name, c.status]),
    [['delegate_once', 'completed'], ['delegate_capability', 'running']]);
  assertProjection(turn);
  const done = await run(decide(turn, 'approve'));
  assert.equal(done.outcome.status, 'completed');
  assert.ok(!done.events.some(e => e.type === 'message.tool_calls'));
  assertProjection(done);
});

test('two parallel executions publish just two delegation calls, both settled on the checkpoint identities', async () => {
  const run = session(new Script([call('plan_request', { goal: 'Both' })]),
    new Script([plan('north', 'east'), both, complete('north', 'east'), new AIMessage('Done.')]));
  const turn = await run('Both');
  assert.equal(turn.outcome.status, 'completed');
  assert.deepEqual(turn.effects.map(e => e.desk).sort(), ['east', 'north']);
  const branches = turn.events.flatMap(e => e.type === 'message.tool_calls'
    ? e.toolCalls.filter(c => c.name === 'delegate_capability') : []);
  assert.equal(branches.length, 2);
  assert.deepEqual(calls(turn.live).map(c => c.status), ['completed', 'completed', 'completed']);
  assert.equal(facts(turn.live).messages.at(-1)?.references.length, 2);
  assertProjection(turn);
});

test('two pending branches share a review without publishing a speculative delegation', async () => {
  const run = session(new Script([call('plan_request', { goal: 'Both' })]),
    new Script([plan('north', 'east'), both, new AIMessage('Done.')]), ['north', 'east']);
  const paused = await run('Both');
  assert.equal(paused.live.pendingInterrupt?.payload.interactions.length, 2);
  assert.deepEqual(calls(paused.live).map(c => c.name), ['plan_request']);
  assert.deepEqual(paused.effects, []);
  assertProjection(paused);
  const done = await run(decide(paused, 'approve'));
  assert.equal(done.outcome.status, 'completed');
  assert.deepEqual(done.effects.map(e => e.desk).sort(), ['east', 'north']);
  assert.deepEqual(calls(done.live).map(c => c.status), ['completed', 'completed', 'completed']);
  assertProjection(done);
});

for (const decision of ['approve', 'reject'] as const) {
  test(`parallel review and ${decision} preserve the completed sibling across a reconnect`, async () => {
    // Dispatch the reviewed branch first. The stream can publish the other branch first.
    const run = session(new Script([call('plan_request', { goal: 'Both' })]),
      new Script([plan('north', 'east'), both, complete('north', 'east'), new AIMessage('Done.')]), ['north']);
    const paused = await run('Both');
    assert.equal(paused.outcome.status, 'waiting');
    assert.deepEqual(paused.effects.map(e => e.desk), ['east']);
    const items = paused.live.currentPlan?.items;
    const east = items?.find(item => item.capability === 'east');
    const north = items?.find(item => item.capability === 'north');
    assert.ok(east && north);
    const [route, issued] = calls(paused.live);
    assert.deepEqual([route.name, route.args, route.status], ['plan_request', { goal: 'Both' }, 'completed']);
    assert.deepEqual([issued.name, issued.args.item, issued.status], ['delegate_capability', east.id, 'completed']);
    assert.equal(calls(paused.live).length, 2);
    assert.equal(paused.live.pendingInterrupt?.payload.interactions.length, 1);
    assert.equal(paused.live.activeRun, null);
    assert.deepEqual(facts(paused.live).messages, [{ role: 'user', text: 'Both', references: [], files: [] }]);
    assert.ok(paused.events.some(e => e.type === 'operation' && e.phase === 'completed'));
    assert.ok(paused.events.some(e => e.type === 'subagent.message.completed'));
    assert.deepEqual(paused.reloaded.timeline.map(entry => entry.type === 'message' && entry.role),
      ['user', 'assistant', 'assistant']);
    assertProjection(paused);

    const done = await run(decide(paused, decision));
    assert.equal(done.outcome.status, 'completed');
    assert.equal(done.live.pendingInterrupt, null);
    assert.deepEqual(done.effects.map(e => e.desk), decision === 'approve' ? ['east', 'north'] : ['east']);
    const branches = calls(done.reloaded).filter(c => c.name === 'delegate_capability');
    assert.equal(branches.length, 2);
    assert.deepEqual(branches.find(c => c.args.item === east.id), issued);
    const reviewed = branches.find(c => c.args.item === north.id);
    assert.ok(reviewed);
    // The reviewed tool can be refused while its Worker still returns a report.
    assert.equal(reviewed.status, 'completed');
    const reopened = done.events.flatMap(e => e.type === 'message.tool_calls' ? e.toolCalls : []);
    assert.deepEqual(reopened.map(c => c.id), [reviewed.id]);
    assert.notEqual(reviewed.id, issued.id);
    if (decision === 'approve') {
      const messages = facts(done.live).messages;
      assert.deepEqual(messages.map(m => m.role), ['user', 'assistant']);
      const { references } = messages[1];
      assert.equal(references.length, 2);
      assert.equal(new Set(references.map(ref => ref.id)).size, 2);
      for (const effect of done.effects) {
        assert.ok(effect.code);
        assert.equal(references.filter(ref => ref.text.includes(effect.code!)).length, 1);
      }
    }
    assertProjection(done);
  });
}
