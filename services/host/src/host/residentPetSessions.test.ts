import assert from 'node:assert/strict';
import { AIMessage } from '@langchain/core/messages';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentServerMessage } from '@pinpawo/agent-session';
import { buildOrchestratorRunInput, buildReviewSpec, type AgentInvocationHint } from '@pinpawo/pet-agent';

import {
  createResidentPetHost,
  PetSessionNotFoundError,
  PetSessionReviewRefusedError,
  type AgentSessionPeer,
  type PetDispatchLifecycleEvent,
} from '../residentPetHost';
import { FileSaver } from '../fileSaver';
import { buildHostRuntimeConfig } from '../config/runtimeConfig';
import { createTestModelProfiles } from '../testing/modelProfiles';
import { HostToolkitInventoryStore } from '../toolkits/toolkitInventory';

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(message);
}

function events(messages: readonly AgentServerMessage[]) {
  return messages.flatMap((message) => message.type === 'event' ? [message.event] : []);
}

function answerDispatch(lifecycle: PetDispatchLifecycleEvent[], requestId: string) {
  const running = lifecycle.find(event => event.requestId === requestId && event.state === 'running');
  assert.ok(running?.dispatchId && running.dispatchId !== running.resumesDispatchId);
  return running.dispatchId;
}

const review = buildReviewSpec({
  id: 'review-1',
  view: { kind: 'plain', body: 'Approve B?' },
  options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }],
});

/**
 * One Pet whose TUI sits on its active session while a Channel dispatch waits
 * for review in another. Each thread's checkpoint is a plain map entry.
 */
async function createWaitingHost(resolveInvocationContext?: Parameters<typeof createResidentPetHost>[0]['resolveInvocationContext']) {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-session-port-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const runs = new Map<string, string>();
  const threads = new Map<string, { messages: AIMessage[]; reviewing: boolean }>();
  const turns: string[] = [];
  const promptSnapshots: Array<{ threadId: string; kind: string; sections: readonly { id: string; owner?: string; content: string }[]; hint?: AgentInvocationHint }> = [];
  // Tests hold a resumed run, or one checkpoint read, open on these.
  const gates: {
    resume?: Promise<void>;
    read?: Promise<void>;
    resumeFailure?: Error;
    contextFailure?: Error;
    settlementFailure?: Error;
  } = {};
  const reads: string[] = [];
  const settlements: string[] = [];
  const host = await createResidentPetHost({
    petId: 'pet',
    petName: 'Pet',
    modelProfiles: createTestModelProfiles(),
    capabilities: [],
    toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath),
    runtimeConfig,
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    sessionStatePath: join(runtimeConfig.stateRoot, 'pet-sessions.json'),
    ...(resolveInvocationContext ? { resolveInvocationContext } : {}),
    loadContext: async () => {
      const failure = gates.contextFailure;
      gates.contextFailure = undefined;
      if (failure) throw failure;
      return { pet: { id: 'pet', name: 'Pet' } };
    },
    graphService: {
      readThreadState: async (setup: { input: { threadId?: string } }) => {
        const threadId = setup.input.threadId ?? '';
        reads.push(threadId);
        const thread = threads.get(threadId);
        const read = gates.read;
        gates.read = undefined;
        await read;
        return {
          runId: runs.get(threadId), messages: thread?.messages ?? [],
          pendingInterrupt: thread?.reviewing
            ? { interruptId: 'interrupt-1', payload: { kind: 'human_review' as const, reviews: [review] } }
            : null,
          acceptsResume: thread?.reviewing ?? false,
          currentPlan: null,
        };
      },
      settleAbortedRun: async (setup: { input: { threadId?: string } }) => {
        const threadId = setup.input.threadId ?? '';
        settlements.push(threadId);
        if (gates.settlementFailure) throw gates.settlementFailure;
        return threads.get(threadId)?.reviewing
          ? { interruptId: 'interrupt-1', payload: { kind: 'human_review', reviews: [review] } }
          : null;
      },
    } as never,
    runAgentTurn: async ({ request, setup, emitEvent }) => {
      const threadId = setup.input.threadId ?? '';
      turns.push(`${threadId}:${request.kind}`);
      promptSnapshots.push({ threadId, kind: request.kind, sections: [...(setup.input.context?.systemPromptSections ?? [])], ...(setup.input.context?.hint ? { hint: setup.input.context.hint } : {}) });
      if (request.kind === 'user_message') {
        const { runId } = buildOrchestratorRunInput(setup.input.messages);
        setup.beforeRun?.(runId);
        runs.set(threadId, runId);
        threads.set(threadId, { messages: [new AIMessage('needs approval')], reviewing: true });
        emitEvent({
          type: 'interrupt.requested',
          requestId: request.requestId,
          pendingInterrupt: {
            interruptId: 'interrupt-1',
            payload: { kind: 'human_review', interactions: [] },
          },
        });
        return { status: 'waiting', pendingInterrupt: { interruptId: 'interrupt-1', payload: { kind: 'human_review', reviews: [review] } } };
      }
      await gates.resume;
      if (gates.resumeFailure) throw gates.resumeFailure;
      threads.set(threadId, { messages: [new AIMessage('approved')], reviewing: false });
      emitEvent({
        type: 'message.completed', requestId: request.requestId, messageId: 'm-approved', role: 'assistant', text: 'approved',
      });
      return { status: 'completed', reply: 'approved' };
    },
  });
  const lifecycle: PetDispatchLifecycleEvent[] = [];
  host.resident.dispatch.onDispatchLifecycle((event) => lifecycle.push(event));
  return { host, threads, turns, lifecycle, gates, promptSnapshots, reads, settlements };
}

test('an exact session is read, followed and reviewed without changing the active session', async () => {
  const { host, turns, lifecycle } = await createWaitingHost();
  const tui: AgentServerMessage[] = [];
  const tuiPeer: AgentSessionPeer = { isConnected: () => true, send: (message) => { tui.push(message); return true; } };
  const petLevel: AgentServerMessage[] = [];
  try {
    await host.interaction.connect(tuiPeer);
    host.interaction.subscribe((message) => petLevel.push(message));
    const active = await host.interaction.snapshot();
    assert.equal(active.type, 'session.snapshot.result');
    const activeId = active.type === 'session.snapshot.result' ? active.snapshot.session.sessionId : '';

    const target = 'pet:0000000b';
    const scope = { namespace: 'channel', id: 'test-channel' };
    const dispatchTarget = { scope, sessionId: target };
    await host.resident.dispatch.dispatch({
      request: 'work in B', dispatchId: 'd-1', session: { id: target, create: true }, scope,
      origin: { namespace: 'channel', id: 'original-message' },
    });
    await waitFor(() => lifecycle.some((event) => event.state === 'waiting'), 'B did not wait for review');

    // The waiting run belongs to B: neither the TUI nor the Pet-level stream saw it.
    assert.equal(events([...tui, ...petLevel]).length, 0);

    const snapshot = await host.sessions.snapshot(target);
    assert.equal(snapshot.session.sessionId, target);
    assert.equal(snapshot.session.pendingInterrupt?.interruptId, 'interrupt-1');
    assert.equal(snapshot.session.activeRun, null);

    const observed: AgentServerMessage[] = [];
    const detach = await host.sessions.observe(target, (message) => observed.push(message));
    assert.equal(observed[0]?.type, 'session.snapshot.result');

    // An answer to an interrupt that is not current is refused before the Host takes it.
    await assert.rejects(host.resident.dispatch.review(target, {
      requestId: 'stale', interruptId: 'old-interrupt', value: { decisions: [{ interactionId: 'review-1', selectedOptionId: 'approve' }] },
    }), (error) => error instanceof PetSessionReviewRefusedError && error.code === 'review_closed');

    await host.resident.dispatch.review(target, {
      requestId: 'approve-b', interruptId: 'interrupt-1', value: { decisions: [{ interactionId: 'review-1', selectedOptionId: 'approve' }] },
    });
    await waitFor(() => lifecycle.some((event) => event.state === 'completed'), 'the dispatch did not continue');

    // Same Session, distinct submissions. Only the first came from a Channel message.
    assert.equal(turns.at(-1)?.endsWith(':resume'), true);
    const completed = lifecycle.find((event) => event.state === 'completed');
    assert.ok(completed?.dispatchId && completed.dispatchId !== 'd-1');
    assert.equal(completed.resumesDispatchId, 'd-1');
    assert.equal(completed.requestId, 'approve-b');
    const settled = await host.sessions.snapshot(target);
    assert.equal('reviewDispatchReceipt' in settled.session, false);
    assert.deepEqual(settled.reviewDispatchReceipt, {
      dispatchId: completed.dispatchId, requestId: 'approve-b', interruptId: 'interrupt-1', status: 'consumed',
    });
    assert.deepEqual(host.resident.dispatch.readExecution(dispatchTarget).recent,
      [{ dispatchId: completed.dispatchId, state: 'completed', resumesDispatchId: 'd-1', sourceMessageId: 'original-message' }]);
    assert.equal(completed?.sessionId, target);
    assert.deepEqual(
      events(observed).filter((event) => event.requestId === 'approve-b').map((event) => event.type),
      ['run.started', 'message.completed'],
    );
    assert.equal(events([...tui, ...petLevel]).length, 0);

    const after = await host.interaction.snapshot();
    assert.equal(after.type === 'session.snapshot.result' && after.snapshot.session.sessionId, activeId);

    // A second answer to the same review finds it closed and runs nothing.
    const turnCount = turns.length;
    await assert.rejects(host.resident.dispatch.review(target, {
      requestId: 'again', interruptId: 'interrupt-1', value: { decisions: [{ interactionId: 'review-1', selectedOptionId: 'approve' }] },
    }), (error) => error instanceof PetSessionReviewRefusedError && error.code === 'review_closed');
    assert.equal(turns.length, turnCount);
    detach();
  } finally {
    await host.close();
  }
});

test('review receipt uses one native read and a provider timeout stays failed in both surfaces', async (t) => {
  const { host, turns, lifecycle, gates, reads, settlements } = await createWaitingHost();
  t.after(() => host.close());
  const sessionId = 'pet:0000000b';
  const scope = { namespace: 'channel', id: 'review-channel' };
  await host.resident.dispatch.dispatch({ request: 'review', dispatchId: 'original', session: { id: sessionId, create: true }, scope });
  await waitFor(() => lifecycle.some(event => event.state === 'waiting') &&
    !host.resident.dispatch.getQueueSnapshot().activeDispatch, 'original dispatch did not settle');
  const threadId = turns[0]!.split(':user_message')[0]!;
  const observed: AgentServerMessage[] = [];
  const detach = await host.sessions.observe(sessionId, message => observed.push(message));
  t.after(detach);
  reads.length = 0;
  const answer = (requestId: string, selectedOptionId: string) => host.resident.dispatch.review(sessionId, {
    requestId, interruptId: 'interrupt-1', value: { decisions: [{ interactionId: 'review-1', selectedOptionId }] },
  });

  await assert.rejects(answer('invalid-option', 'unknown'), PetSessionReviewRefusedError);
  await waitFor(() => host.resident.dispatch.getQueueSnapshot().queuedConversations === 0, 'invalid answer did not settle');
  assert.equal(reads.filter(id => id === threadId).length, 1, 'receipt and validation share one native read');
  assert.equal(turns.length, 1);
  assert.ok(!events(observed).some(event => event.requestId === 'invalid-option'));
  assert.equal(lifecycle.some(event => event.requestId === 'invalid-option'), false);

  gates.resumeFailure = new DOMException('provider timed out', 'TimeoutError');
  await answer('timeout', 'approve');
  await waitFor(() => lifecycle.some(event => event.requestId === 'timeout' && event.state !== 'running'),
    'answer did not settle');
  assert.deepEqual(lifecycle.filter(event => event.requestId === 'timeout').map(event => event.state), ['running', 'failed']);
  assert.ok(events(observed).some(event => event.type === 'error' && event.requestId === 'timeout'));
  assert.deepEqual(settlements, [threadId]);
  const failed = await host.sessions.snapshot(sessionId);
  assert.equal(failed.session.pendingInterrupt, null);
  assert.deepEqual(failed.reviewDispatchReceipt, {
    dispatchId: answerDispatch(lifecycle, 'timeout'), requestId: 'timeout', interruptId: 'interrupt-1', status: 'unknown',
  });

  gates.resumeFailure = undefined;
  await waitFor(() => host.resident.dispatch.getQueueSnapshot().queuedConversations === 0, 'timeout did not release the gate');
  await assert.rejects(answer('retry', 'approve'), PetSessionReviewRefusedError);
  assert.equal(lifecycle.some(event => event.requestId === 'retry'), false);
});

test('provider snapshots stay scoped across dispatch, mutation, resume and ordinary chat', async () => {
  const id = 'channel:collaboration';
  const original = [{ id, owner: 'channel', content: 'Channel A original' }];
  const originalHint = { source: 'channel', instruction: 'A original instruction', focus: 'A original focus' };
  const sections = new Map([
    ['A', original],
    ['B', [{ id, owner: 'channel', content: 'Channel B' }]],
  ]);
  const resolvedTargets: Array<{ petId: string; sessionId?: string; scope: { namespace: string; id: string } }> = [];
  const { host, lifecycle, promptSnapshots } = await createWaitingHost(async (target) => {
    resolvedTargets.push(target);
    return { systemPromptSections: sections.get(target.scope.id), hint: target.scope.id === 'A' ? originalHint : { source: 'channel', instruction: 'B instruction' } };
  });
  const tuiPeer: AgentSessionPeer = { isConnected: () => true, send: () => true };
  const onlyChannel = (sections: readonly { id: string; content: string }[]) => sections.filter((section) => section.id === id);
  try {
    await host.interaction.connect(tuiPeer);
    const a = 'pet:0000000a';
    const b = 'pet:0000000b';
    await host.resident.dispatch.dispatch({
      request: 'A', dispatchId: 'dispatch-a', session: { id: a, create: true },
      scope: { namespace: 'channel', id: 'A' },
    });
    original[0]!.content = 'Channel A edited after admission';
    originalHint.focus = 'A edited focus';
    await waitFor(() => lifecycle.some((event) => event.dispatchId === 'dispatch-a' && event.state === 'waiting'), 'A did not suspend');
    await host.resident.dispatch.dispatch({
      request: 'B', dispatchId: 'dispatch-b', session: { id: b, create: true },
      scope: { namespace: 'channel', id: 'B' },
    });
    await waitFor(() => lifecycle.some((event) => event.dispatchId === 'dispatch-b' && event.state === 'waiting'), 'B did not suspend');
    const starts = promptSnapshots.filter((entry) => entry.kind === 'user_message');
    assert.deepEqual(starts.map((entry) => onlyChannel(entry.sections)), [
      [{ id, owner: 'channel', content: 'Channel A original' }],
      [{ id, owner: 'channel', content: 'Channel B' }],
    ]);
    await host.resident.dispatch.review(a, {
      requestId: 'resume-a', interruptId: 'interrupt-1', value: { decisions: [{ interactionId: 'review-1', selectedOptionId: 'approve' }] },
    });
    await waitFor(() => lifecycle.some((event) => event.resumesDispatchId === 'dispatch-a' && event.state === 'completed'), 'A did not resume');
    assert.deepEqual(starts.map(entry => entry.hint), [
      { source: 'channel', instruction: 'A original instruction', focus: 'A original focus' },
      { source: 'channel', instruction: 'B instruction' },
    ]);
    const resume = promptSnapshots.find((entry) => entry.kind === 'resume');
    assert.deepEqual(resume?.hint, { source: 'channel', instruction: 'A original instruction', focus: 'A original focus' });
    assert.deepEqual(onlyChannel(resume?.sections ?? []), [{ id, owner: 'channel', content: 'Channel A original' }]);
    await host.interaction.handle(tuiPeer, { type: 'chat_request', requestId: 'plain-chat', message: 'ordinary chat' });
    assert.deepEqual(onlyChannel(promptSnapshots.at(-1)?.sections ?? []), [], 'ordinary chat does not inherit a Channel prompt');
    assert.equal(Object.hasOwn(promptSnapshots.at(-1)!, 'hint'), false);
    assert.deepEqual(resolvedTargets, [
      { petId: 'pet', sessionId: a, scope: { namespace: 'channel', id: 'A' }, request: 'A' },
      { petId: 'pet', sessionId: b, scope: { namespace: 'channel', id: 'B' }, request: 'B' },
    ]);
  } finally {
    await host.close();
  }
});

test('a failing context provider rejects admission without creating a session', async () => {
  const { host, lifecycle } = await createWaitingHost(async () => { throw new Error('context unavailable'); });
  try {
    await assert.rejects(host.resident.dispatch.dispatch({
      request: 'work', session: { id: 'pet:0000000c', create: true }, scope: { namespace: 'channel', id: 'c' },
    }), /context unavailable/);
    await assert.rejects(host.sessions.snapshot('pet:0000000c'), PetSessionNotFoundError);
    assert.equal(lifecycle.length, 0);
  } finally {
    await host.close();
  }
});

test('provider receives a stable target while admission waits, and a closed Host rejects the result', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let targetSeen: { petId: string; sessionId?: string; scope: { namespace: string; id: string } } | undefined;
  const { host, lifecycle } = await createWaitingHost(async (target) => {
    targetSeen = target;
    await gate;
    return [{ id: 'context', content: 'value' }];
  });
  const session = { id: 'pet:0000000d', create: true };
  const scope = { namespace: 'channel', id: 'A' };
  const admission = host.resident.dispatch.dispatch({ request: 'work', session, scope });
  session.id = 'pet:0000000e';
  scope.id = 'B';
  assert.deepEqual(targetSeen, { petId: 'pet', sessionId: 'pet:0000000d', scope: { namespace: 'channel', id: 'A' }, request: 'work' });
  await host.close();
  release();
  await assert.rejects(admission, /closing/);
  assert.equal(lifecycle.length, 0);
});

test('an unknown session is refused without creating one', async () => {
  const { host } = await createWaitingHost();
  try {
    await assert.rejects(host.sessions.snapshot('pet:deadbeef'), PetSessionNotFoundError);
    await assert.rejects(host.sessions.observe('pet:deadbeef', () => undefined), PetSessionNotFoundError);
    await assert.rejects(host.resident.dispatch.review('pet:deadbeef', {
      requestId: 'r', interruptId: 'i', value: { decisions: [] },
    }), PetSessionNotFoundError);
    await assert.rejects(host.sessions.snapshot('pet:deadbeef'), PetSessionNotFoundError);
  } finally {
    await host.close();
  }
});

test('observing the active session follows its conversation turns', async () => {
  const { host } = await createWaitingHost();
  const tuiPeer: AgentSessionPeer = { isConnected: () => true, send: () => true };
  try {
    await host.interaction.connect(tuiPeer);
    const active = await host.interaction.snapshot();
    const activeId = active.type === 'session.snapshot.result' ? active.snapshot.session.sessionId : '';
    const observed: AgentServerMessage[] = [];
    const detach = await host.sessions.observe(activeId, (message) => observed.push(message));
    await host.interaction.handle(tuiPeer, { type: 'chat_request', requestId: 'chat-1', message: 'hello' });
    assert.ok(events(observed).some((event) => event.type === 'run.started' && event.requestId === 'chat-1'));
    const snapshot = await host.sessions.snapshot(activeId);
    assert.equal(snapshot.session.pendingInterrupt?.interruptId, 'interrupt-1');
    detach();
  } finally {
    await host.close();
  }
});

async function waitInReview(host: Awaited<ReturnType<typeof createWaitingHost>>) {
  const target = 'pet:0000000b';
  await host.host.resident.dispatch.dispatch({ request: 'work in B', dispatchId: 'd-1', session: { id: target, create: true } });
  await waitFor(() => host.lifecycle.some((event) => event.state === 'waiting'), 'B did not wait for review');
  return target;
}

const approve = (requestId: string) => ({
  requestId, interruptId: 'interrupt-1', value: { decisions: [{ interactionId: 'review-1', selectedOptionId: 'approve' }] },
});

test('a second answer while the first is resuming is refused as busy, and runs nothing', async () => {
  const waiting = await createWaitingHost();
  const { host, turns, lifecycle, gates, reads } = waiting;
  let open!: () => void;
  let finishValidation!: () => void;
  gates.resume = new Promise((resolve) => { open = resolve; });
  try {
    const target = await waitInReview(waiting);
    // Two windows answer the same review together.
    const readsBefore = reads.length;
    gates.read = new Promise(resolve => { finishValidation = resolve; });
    const first = host.resident.dispatch.review(target, approve('first'));
    await waitFor(() => reads.length > readsBefore, 'the first answer never entered validation');
    const beforeAcceptance = await host.sessions.snapshot(target);
    assert.equal(beforeAcceptance.session.activeRun, null);
    assert.equal(beforeAcceptance.session.pendingInterrupt?.interruptId, 'interrupt-1');
    await assert.rejects(
      host.resident.dispatch.review(target, approve('second')),
      (error) => error instanceof PetSessionReviewRefusedError && error.code === 'session_busy',
    );
    finishValidation();
    await first;
    await waitFor(() => turns.some((turn) => turn.endsWith(':resume')), 'the first answer did not resume');
    const duringResume = await host.sessions.snapshot(target);
    assert.equal(duringResume.session.activeRun?.requestId, 'first');
    assert.deepEqual(duringResume.reviewDispatchReceipt, {
      dispatchId: answerDispatch(lifecycle, 'first'), requestId: 'first', interruptId: 'interrupt-1', status: 'admitted',
    });
    assert.equal('reviewDispatchReceipt' in duringResume.session, false);
    assert.equal(duringResume.session.pendingInterrupt, null, 'an accepted review must not reappear on a new observer');
    await assert.rejects(
      host.resident.dispatch.review(target, approve('third')),
      (error) => error instanceof PetSessionReviewRefusedError && error.code === 'session_busy',
    );
    open();
    await waitFor(() => lifecycle.some((event) => event.state === 'completed'), 'the dispatch did not continue');
    assert.equal(turns.filter((turn) => turn.endsWith(':resume')).length, 1);
  } finally {
    finishValidation?.();
    open();
    await host.close();
  }
});

test('a snapshot read across the end of a run is read again, so the final reply is not lost', async () => {
  const waiting = await createWaitingHost();
  const { host, turns, lifecycle, gates, reads } = waiting;
  let finishRun!: () => void;
  gates.resume = new Promise((resolve) => { finishRun = resolve; });
  try {
    const target = await waitInReview(waiting);
    await host.resident.dispatch.review(target, approve('approve-b'));
    await waitFor(() => turns.some((turn) => turn.endsWith(':resume')), 'the answer did not resume');

    // The checkpoint read starts while the run is live and returns the state
    // from before it; the run settles in between.
    let releaseRead!: () => void;
    gates.read = new Promise((resolve) => { releaseRead = resolve; });
    const targetThread = turns[0]!.split(':user_message')[0]!;
    const countReads = () => reads.filter(id => id === targetThread).length;
    const before = countReads();
    const reading = host.sessions.snapshot(target);
    await new Promise((resolve) => setTimeout(resolve, 0));
    finishRun();
    await waitFor(() => lifecycle.some((event) => event.state === 'completed'), 'the run did not settle');
    releaseRead();

    const snapshot = await reading;
    // Initial observation, execution summary, then just one new observation
    // even though both the active run and the receipt changed.
    assert.equal(countReads() - before, 3);
    assert.equal(snapshot.session.activeRun, null);
    assert.equal(snapshot.session.pendingInterrupt, null);
    assert.ok(JSON.stringify(snapshot.session.timeline).includes('approved'));
  } finally {
    finishRun();
    await host.close();
  }
});

test('a setup failure restores the exact review for a new explicit decision, never a replay', async (t) => {
  const fixture = await createWaitingHost();
  const { host, gates, lifecycle, turns } = fixture;
  t.after(() => host.close());
  const sessionId = await waitInReview(fixture);
  let atError: ReturnType<typeof host.sessions.snapshot> | undefined;
  const detach = await host.sessions.observe(sessionId, message => {
    if (message.type !== 'event' || message.event.requestId !== 'setup') return;
    if (message.event.type === 'run.started') gates.contextFailure = new Error('setup unavailable');
    if (message.event.type === 'error') atError = host.sessions.snapshot(sessionId);
  });
  t.after(detach);
  // An unrelated window did not send either request and only knows this Session.
  const passive: ReturnType<typeof host.sessions.snapshot>[] = [];
  t.after(await host.sessions.observe(sessionId, message => {
    if (message.type === 'event' && (message.event.type === 'error' || message.event.type === 'message.completed')) {
      passive.push(host.sessions.snapshot(sessionId));
    }
  }));
  await host.resident.dispatch.review(sessionId, approve('setup'));
  await waitFor(() => !!atError && !host.resident.dispatch.getQueueSnapshot().queuedConversations, 'setup did not fail');
  assert.equal(turns.length, 1, 'the failed resume never reached the runner');
  const state = await atError!;
  assert.deepEqual(state.reviewDispatchReceipt, {
    dispatchId: answerDispatch(lifecycle, 'setup'), requestId: 'setup', interruptId: 'interrupt-1', status: 'retryable',
  });
  assert.equal(state.session.pendingInterrupt?.interruptId, 'interrupt-1');
  assert.deepEqual(lifecycle.filter(event => event.requestId === 'setup').map(event => event.state), ['running', 'failed']);
  await assert.rejects(host.resident.dispatch.review(sessionId, approve('setup')), PetSessionReviewRefusedError);
  assert.equal(turns.length, 1);
  await host.resident.dispatch.review(sessionId, approve('explicit'));
  await waitFor(() => lifecycle.some(event => event.state === 'completed'), 'fresh answer did not settle');
  assert.equal(lifecycle.find(event => event.state === 'completed')?.resumesDispatchId, 'd-1');
  assert.equal(turns.length, 2);
  const final = await host.sessions.snapshot(sessionId);
  assert.deepEqual(final.reviewDispatchReceipt, {
    dispatchId: answerDispatch(lifecycle, 'explicit'), requestId: 'explicit', interruptId: 'interrupt-1', status: 'consumed',
  });
  assert.notEqual(state.reviewDispatchReceipt.dispatchId, final.reviewDispatchReceipt.dispatchId);
  assert.deepEqual((await Promise.all(passive)).map(({ session, reviewDispatchReceipt }) => [
    reviewDispatchReceipt, session.pendingInterrupt?.interruptId,
  ]), [[state.reviewDispatchReceipt, 'interrupt-1'], [final.reviewDispatchReceipt, undefined]]);
});

test('an unreadable settlement fences the Session even if later reads show no pause', async (t) => {
  const fixture = await createWaitingHost();
  const { host, gates, lifecycle, threads, turns } = fixture;
  t.after(() => host.close());
  const sessionId = await waitInReview(fixture);
  gates.resumeFailure = new Error('outcome uncertain');
  gates.settlementFailure = new Error('state unavailable');
  await host.resident.dispatch.review(sessionId, approve('unconfirmed'));
  await waitFor(() => lifecycle.some(event => event.state === 'failed') &&
    !host.resident.dispatch.getQueueSnapshot().queuedConversations, 'failure did not settle');
  const state = await host.sessions.snapshot(sessionId);
  assert.deepEqual(state.reviewDispatchReceipt, {
    dispatchId: answerDispatch(lifecycle, 'unconfirmed'), requestId: 'unconfirmed', interruptId: 'interrupt-1', status: 'unknown',
  });
  assert.equal(state.session.pendingInterrupt, null);
  await assert.rejects(host.resident.dispatch.review(sessionId, approve('retry')), PetSessionReviewRefusedError);
  for (const thread of threads.values()) thread.reviewing = false;
  await host.resident.dispatch.dispatch({ request: 'blocked', dispatchId: 'queued', session: { id: sessionId } });
  await host.resident.dispatch.dispatch({ request: 'another session', dispatchId: 'other', session: { id: 'pet:0000000c', create: true } });
  await waitFor(() => lifecycle.some(event => event.dispatchId === 'other' && event.state === 'waiting'), 'other Session blocked');
  assert.equal(host.resident.dispatch.getQueueSnapshot().queuedDispatches, 1);
  assert.deepEqual(lifecycle.filter(event => event.dispatchId === 'queued').map(event => event.state), ['queued']);
  assert.equal(turns.length, 3);
});

test('a complete resume during an idle-to-idle snapshot cannot mix a stale checkpoint and a new receipt', async t => {
  const waiting = await createWaitingHost();
  const { host, lifecycle, gates, reads } = waiting;
  t.after(() => host.close());
  const id = await waitInReview(waiting);
  let release!: () => void;
  gates.read = new Promise(resolve => { release = resolve; });
  const start = reads.length;
  const observation = host.sessions.snapshot(id);
  try {
    await waitFor(() => reads.length > start, 'snapshot read did not start');
    await host.resident.dispatch.review(id, approve('fast-answer'));
    await waitFor(() => lifecycle.some(event => event.state === 'completed') &&
      !host.resident.dispatch.getQueueSnapshot().queuedConversations, 'answer did not settle');
  } finally { release(); }
  const snapshot = await observation;
  assert.equal(snapshot.session.activeRun, null);
  assert.equal(snapshot.session.pendingInterrupt, null);
  assert.ok(JSON.stringify(snapshot.session.timeline).includes('approved'));
  assert.deepEqual(snapshot.reviewDispatchReceipt, {
    dispatchId: answerDispatch(lifecycle, 'fast-answer'), requestId: 'fast-answer', interruptId: 'interrupt-1', status: 'consumed',
  });
});
