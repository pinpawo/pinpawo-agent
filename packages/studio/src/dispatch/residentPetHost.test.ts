import assert from 'node:assert/strict';
import { AIMessage } from '@langchain/core/messages';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolvePetCredentialEnvironment } from '../../../../services/host/src/host/petCredentials';
import {
  reduceSession,
  type AgentServerMessage,
} from '@pinpawo/agent-session';
import {
  buildReviewSpec,
} from '@pinpawo/pet-agent';

import { readResidentPetRuntimeContext } from '../../../../services/host/src/host/runtimeContext';
import { createStudioPetHost } from './studioPetHost';
import { ResidentPetInteractionBusyError, type AgentSessionPeer } from '../../../../services/host/src/residentPetHost';
import { type PetDispatchLifecycleEvent } from './contracts';
import { FileSaver } from '../../../../services/host/src/fileSaver';
import { buildHostRuntimeConfig } from '../../../../services/host/src/config/runtimeConfig';
import { createTestModelProfiles } from '../../../../services/host/src/testing/modelProfiles';
import { HostToolkitInventoryStore } from '../../../../services/host/src/toolkits/toolkitInventory';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(message);
}

function peer(messages: unknown[]): AgentSessionPeer {
  return {
    isConnected: () => true,
    send: (message) => {
      messages.push(message);
      return true;
    },
  };
}

test('two resident Pets isolate waiting checkpoints and resume through Agent Session after reconnect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-resident-pets-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const states = new Map<string, {
    messages: AIMessage[];
    pendingInterrupt: ReturnType<typeof buildReviewSpec> | null;
  }>();
  const graphService = {
    readThreadState: async (setup: { input: { threadId?: string } }) => {
      const state = states.get(setup.input.threadId ?? '') ?? {
        messages: [],
        pendingInterrupt: null,
      };
      return {
        messages: state.messages,
        pendingInterrupt: state.pendingInterrupt
          ? {
              interruptId: 'interrupt-1',
              payload: { kind: 'human_review' as const, reviews: [state.pendingInterrupt] },
            }
          : null,
        acceptsResume: state.pendingInterrupt !== null,
        currentPlan: null,
      };
    },
  };
  const checkpointer = new FileSaver(runtimeConfig.checkpointPath);
  const createPet = async (petId: string) => createStudioPetHost({
    petId,
    petName: 'Same display name',
    modelProfiles: createTestModelProfiles(),
    capabilities: [],
    toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer,
    runtimeConfig,
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    sessionStatePath: join(runtimeConfig.stateRoot, `${petId}-sessions.json`),
    graphService: graphService as never,
    runAgentTurn: async ({ request, setup }) => {
      const threadId = setup.input.threadId ?? '';
      const state = states.get(threadId) ?? { messages: [], pendingInterrupt: null };
      if (request.kind === 'user_message') {
        const review = buildReviewSpec({
          id: 'review-1',
          view: { kind: 'plain', body: 'Approve this dispatch?' },
          options: [{
            id: 'approve',
            label: 'Approve',
            decision: { type: 'approve' },
          }],
        });
        states.set(threadId, {
          messages: [new AIMessage('waiting for approval')],
          pendingInterrupt: review,
        });
        return { status: 'waiting', pendingInterrupt: { interruptId: 'interrupt-1', payload: { kind: 'human_review', reviews: [review] } } };
      }
      states.set(threadId, { ...state, pendingInterrupt: null });
      return { status: 'completed', reply: 'approved' };
    },
  });
  const petA = await createPet('pet-a');
  const petB = await createPet('pet-b');

  try {
    petA.resident.dispatch.dispatch({ kind: 'work', request: 'needs review' });
    await waitFor(
      () => petA.resident.dispatch.getQueueSnapshot().state === 'waiting',
      'resident dispatch queue did not enter waiting for human review',
    );
    assert.equal(petA.resident.dispatch.getQueueSnapshot().state, 'waiting');
    assert.equal(petB.resident.dispatch.getQueueSnapshot().state, 'open');

    const firstConnectionMessages: unknown[] = [];
    const firstConnection = peer(firstConnectionMessages);
    await petA.interaction.connect(firstConnection);
    await petA.interaction.disconnect(firstConnection);

    const resumedConnectionMessages: unknown[] = [];
    const resumedConnection = peer(resumedConnectionMessages);
    await petA.interaction.connect(resumedConnection);
    await petA.interaction.handle(resumedConnection, {
      type: 'session.snapshot.get',
      requestId: 'snapshot-waiting',
    });
    const waitingSnapshot = resumedConnectionMessages.find((message) => (
      (message as { type?: string }).type === 'session.snapshot.result'
    )) as { snapshot?: { session?: { pendingInterrupt?: unknown } } } | undefined;
    assert.ok(waitingSnapshot?.snapshot?.session?.pendingInterrupt);

    const observed: AgentServerMessage[] = [];
    const unsubscribe = petA.interaction.subscribe((message) => observed.push(message));
    const httpSnapshot = await petA.interaction.snapshot();
    assert.equal(httpSnapshot.type, 'session.snapshot.result');
    assert.equal(petA.interaction.getQueueSnapshot().state, 'waiting');
    await petA.interaction.request({
      type: 'interrupt.resume', requestId: 'stale-resume', interruptId: 'stale-id', value: {},
    });
    assert.equal(petA.interaction.getQueueSnapshot().state, 'waiting');
    assert.ok(observed.some((message) => message.type === 'event' && message.event.type === 'error'));
    // A passive observer disconnect does not own the command or the TUI.
    unsubscribe();
    await petA.interaction.request({
      type: 'interrupt.resume',
      requestId: 'resume-1',
      interruptId: 'interrupt-1',
      value: { decisions: [{ interactionId: 'review-1', selectedOptionId: 'approve' }] },
    });
    assert.equal(petA.resident.dispatch.getQueueSnapshot().state, 'open');
    assert.ok(resumedConnectionMessages.some((message) =>
      (message as AgentServerMessage).type === 'event'
      && (message as Extract<AgentServerMessage, { type: 'event' }>).event.requestId === 'resume-1'));
    await petA.interaction.disconnect(resumedConnection);

    const finalConnectionMessages: unknown[] = [];
    const finalConnection = peer(finalConnectionMessages);
    await petA.interaction.connect(finalConnection);
    await petA.interaction.handle(finalConnection, {
      type: 'session.snapshot.get',
      requestId: 'snapshot-resumed',
    });
    const resumedSnapshot = finalConnectionMessages.find((message) => (
      (message as { type?: string }).type === 'session.snapshot.result'
    )) as { snapshot?: { session?: { pendingInterrupt?: unknown } } } | undefined;
    assert.equal(resumedSnapshot?.snapshot?.session?.pendingInterrupt, null);
    await petA.interaction.disconnect(finalConnection);
  } finally {
    await Promise.all([petA.close(), petB.close()]);
  }
});

test('dispatch and conversation publish the same Agent Session event stream', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-resident-events-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const blockingTurnStarted = deferred();
  let blockingStarts = 0;
  let dispatchCallerMetadata: unknown;
  const graphService = {
    readThreadState: async () => ({
      messages: [],
      pendingInterrupt: null,
      currentPlan: null,
    }),
    // The cancelled dispatch leaves nothing to continue, so it reports a
    // plain interruption.
    settleAbortedRun: async () => null,
  };
  const host = await createStudioPetHost({
    petId: 'pet-events',
    petName: 'pet-events',
    modelProfiles: createTestModelProfiles(),
    capabilities: [],
    toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath),
    runtimeConfig,
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    sessionStatePath: join(runtimeConfig.stateRoot, 'pet-events-sessions.json'),
    graphService: graphService as never,
    runAgentTurn: async ({ request, setup, emitEvent }) => {
      const text = request.kind === 'user_message' ? request.message : 'resumed';
      if (text === 'from host') {
        dispatchCallerMetadata = AsyncLocalStorageProviderSingleton
          .getRunnableConfig()?.metadata;
      }
      if (text === 'blocking host turn') {
        blockingStarts += 1;
        blockingTurnStarted.resolve();
        await new Promise<void>((resolve) => {
          const signal = setup.input.signal;
          if (!signal || signal.aborted) return resolve();
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { status: 'interrupted' };
      }
      if (text === 'failing host turn') {
        throw new Error('Connection error');
      }
      emitEvent({
        type: 'message.delta',
        requestId: request.requestId,
        messageId: `${request.requestId}-assistant`,
        role: 'assistant',
        text: `handling ${text}`,
      });
      emitEvent({
        type: 'message.completed',
        requestId: request.requestId,
        messageId: `${request.requestId}-assistant`,
        role: 'assistant',
        text: `handled ${text}`,
      });
      return { status: 'completed', reply: `handled ${text}` };
    },
  });
  const sourceMessages: unknown[] = [];
  const lifecycleEvents: Array<{ state: string; dispatchId: string; error?: string }> = [];
  const source = peer(sourceMessages);
  await host.interaction.connect(source);
  const stopLifecycleObservation = host.resident.dispatch.onDispatchLifecycle((event) => {
    lifecycleEvents.push({
      state: event.state,
      dispatchId: event.dispatchId,
      ...(event.error ? { error: event.error } : {}),
    });
  });

  try {
    AsyncLocalStorageProviderSingleton.runWithConfig({
      callbacks: [],
      metadata: { caller: 'studio-plugin-run' },
    }, () => {
      host.resident.dispatch.dispatch({ kind: 'work', request: 'from host', dispatchId: 'studio-dispatch-1' });
    });
    await waitFor(
      () => sourceMessages.some((message) => (
        (message as { event?: { type?: string } }).event?.type === 'message.completed'
      )),
      'resident dispatch did not publish its completed message event',
    );
    for (const messages of [sourceMessages]) {
      const events = messages.flatMap((message) => (
        (message as { type?: string }).type === 'event'
          ? [(message as { event: { type: string; initiator?: string } }).event]
          : []
      ));
      assert.deepEqual(events.map((event) => event.type), [
        'run.started',
        'message.delta',
        'message.completed',
      ]);
      assert.equal(events[0]?.initiator, 'host');
    }
    assert.equal(
      (dispatchCallerMetadata as { caller?: string } | undefined)?.caller,
      undefined,
    );
    assert.deepEqual(lifecycleEvents.slice(0, 4), [
      { state: 'queued', dispatchId: 'studio-dispatch-1' },
      { state: 'running', dispatchId: 'studio-dispatch-1' },
      { state: 'message', dispatchId: 'studio-dispatch-1' },
      { state: 'completed', dispatchId: 'studio-dispatch-1' },
    ]);

    host.resident.dispatch.dispatch({
      kind: 'work',
      request: 'failing host turn',
      dispatchId: 'studio-dispatch-failed',
    });
    await waitFor(
      () => lifecycleEvents.some((event) => (
        event.state === 'failed' && event.dispatchId === 'studio-dispatch-failed'
      )),
      'failed resident dispatch did not publish its lifecycle observation',
    );
    assert.deepEqual(lifecycleEvents.at(-1), {
      state: 'failed',
      dispatchId: 'studio-dispatch-failed',
      error: 'Connection error',
    });

    sourceMessages.length = 0;
    await host.interaction.handle(source, {
      type: 'chat_request',
      requestId: 'client-run-1',
      message: 'from client',
    });
    for (const messages of [sourceMessages]) {
      const events = messages.flatMap((message) => (
        (message as { type?: string }).type === 'event'
          ? [(message as { event: { type: string; initiator?: string } }).event]
          : []
      ));
      assert.deepEqual(events.map((event) => event.type), [
        'run.started',
        'message.delta',
        'message.completed',
      ]);
      assert.equal(events[0]?.initiator, 'client');
    }

    sourceMessages.length = 0;
    host.resident.dispatch.dispatch({
      kind: 'work',
      request: 'blocking host turn',
    });
    await blockingTurnStarted.promise;
    const startedEnvelope = sourceMessages.find((message) => (
      (message as { type?: string; event?: { type?: string } }).event?.type === 'run.started'
    )) as { requestId?: string } | undefined;
    assert.ok(startedEnvelope?.requestId);
    await host.interaction.handle(source, {
      type: 'run.interrupt',
      requestId: startedEnvelope.requestId,
    });
    // The stop is a signal; the run reports its interruption once it settles.
    await waitFor(() => sourceMessages.some((message) => (
      (message as { event?: { type?: string } }).event?.type === 'run.interrupted'
    )), 'interrupted dispatch did not report run.interrupted');
    await waitFor(() => host.interaction.getQueueSnapshot().state === 'open', 'dispatch did not settle');
    // Stop commands cross the transport boundary in either direction.
    for (const owner of ['http', 'tui']) {
      const started = blockingStarts;
      const command = { type: 'chat_request' as const, requestId: `${owner}-blocking`, message: 'blocking host turn' };
      const running = owner === 'http'
        ? host.interaction.request(command)
        : host.interaction.handle(source, command);
      await waitFor(() => blockingStarts > started, 'conversation did not start');
      const stop = { type: 'run.interrupt' as const, requestId: command.requestId };
      if (owner === 'http') await host.interaction.handle(source, stop);
      else await host.interaction.request(stop);
      await running;
      assert.equal(host.interaction.getQueueSnapshot().state, 'open');
    }
  } finally {
    stopLifecycleObservation();
    await host.close();
  }
});

test('a TUI attaching mid-dispatch snapshots the resident run and projects later events', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-resident-late-observer-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const turnStarted = deferred();
  const releaseTurn = deferred();
  const graphService = {
    readThreadState: async () => ({
      messages: [],
      pendingInterrupt: null,
      currentPlan: null,
    }),
  };
  const host = await createStudioPetHost({
    petId: 'pet-late-observer',
    petName: 'pet-late-observer',
    modelProfiles: createTestModelProfiles(),
    capabilities: [],
    toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath),
    runtimeConfig,
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    sessionStatePath: join(runtimeConfig.stateRoot, 'late-observer-sessions.json'),
    graphService: graphService as never,
    runAgentTurn: async ({ request, emitEvent }) => {
      turnStarted.resolve();
      await releaseTurn.promise;
      emitEvent({
        type: 'message.delta',
        requestId: request.requestId,
        messageId: 'late-assistant',
        role: 'assistant',
        text: 'finishing ',
      });
      emitEvent({
        type: 'message.completed',
        requestId: request.requestId,
        messageId: 'late-assistant',
        role: 'assistant',
        text: 'finishing work',
      });
      return { status: 'completed', reply: 'finishing work' };
    },
  });
  const messages: AgentServerMessage[] = [];
  const observer = peer(messages);

  try {
    await host.resident.dispatch.dispatch({ kind: 'work', request: 'already running' });
    await turnStarted.promise;
    await host.interaction.connect(observer);
    await host.interaction.handle(observer, {
      type: 'session.snapshot.get',
      requestId: 'late-snapshot',
    });

    const snapshot = messages.find((message) => (
      message.type === 'session.snapshot.result'
      && message.requestId === 'late-snapshot'
    ));
    assert.equal(snapshot?.type, 'session.snapshot.result');
    if (snapshot?.type !== 'session.snapshot.result') return;
    const requestId = snapshot.snapshot.session.activeRun?.requestId;
    assert.match(requestId ?? '', /^host-/);

    releaseTurn.resolve();
    await waitFor(
      () => messages.some((message) => (
        message.type === 'event'
        && message.event.type === 'message.completed'
      )),
      'late observer did not receive the remaining dispatch events',
    );

    let projected = snapshot.snapshot.session;
    for (const message of messages) {
      if (message.type !== 'event' || message.event.requestId !== requestId) continue;
      projected = reduceSession(projected, {
        type: 'runtime.event',
        event: message.event,
      }, { observedAt: Date.now() });
    }
    assert.equal(projected.activeRun, null);
    assert.ok(projected.timeline.some((entry) => (
      entry.type === 'message'
      && entry.role === 'assistant'
      && entry.status === 'completed'
      && entry.text === 'finishing work'
    )));
  } finally {
    releaseTurn.resolve();
    await host.close();
  }
});

test('resident policy updates reach conversation and dispatch without changing another Host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-host-config-'));
  const seen: Array<{ petId: string; mode: string | undefined; safetyLevel: unknown; workdir: unknown }> = [];
  const persisted: unknown[] = [];
  const makeHost = async (petId: string) => {
    const runtimeConfig = buildHostRuntimeConfig(join(root, petId));
    return createStudioPetHost({
      petId, petName: petId,
      modelProfiles: createTestModelProfiles(),
      runtimeConfig,
      toolAuthorizationMode: 'full_access',
      autoAuthorizationSafetyLevel: 'relaxed',
      capabilities: [],
      toolkitInventory: new HostToolkitInventoryStore(),
      checkpointer: new FileSaver(runtimeConfig.checkpointPath),
      sessionStatePath: runtimeConfig.tuiSessionPath,
      persistToolAuthorizationMode: (mode, safetyLevel) => { persisted.push({ mode, safetyLevel }); },
      graphService: {
        readThreadState: async () => ({ messages: [], pendingInterrupt: null, hasPendingContinuation: false, currentPlan: null }),
      } as never,
      runAgentTurn: async ({ setup }) => {
        seen.push({ petId, mode: setup.input.globalReviewPolicy?.mode,
          safetyLevel: setup.input.globalReviewPolicy && 'safetyLevel' in setup.input.globalReviewPolicy
            ? setup.input.globalReviewPolicy.safetyLevel : undefined,
          workdir: setup.input.context?.workdir });
        return { status: 'completed', reply: 'done' };
      },
    });
  };
  const hostA = await makeHost('a');
  const hostB = await makeHost('b');
  const connection = peer([]);
  try {
    await hostA.interaction.connect(connection);
    await hostA.interaction.handle(connection, {
      type: 'runtime_config.update', requestId: 'policy',
      toolAuthorizationMode: 'require_authorization', autoAuthorizationSafetyLevel: 'strict',
    });
    await hostA.interaction.handle(connection, {
      type: 'chat_request', requestId: 'chat', message: 'from conversation',
    });
    hostA.resident.dispatch.dispatch({ kind: 'work', request: 'from dispatch' });
    hostB.resident.dispatch.dispatch({ kind: 'work', request: 'from other Host' });
    await waitFor(() => seen.length === 3, 'both dispatches must reach the shared run boundary');
    assert.deepEqual(persisted, [{ mode: 'require_authorization', safetyLevel: 'strict' }]);
    const a = seen.filter(entry => entry.petId === 'a');
    assert.equal(a.length, 2);
    for (const entry of a) {
      assert.deepEqual(entry, { petId: 'a', mode: 'require_authorization', safetyLevel: 'strict', workdir: join(root, 'a') });
    }
    assert.deepEqual(seen.find(entry => entry.petId === 'b'), {
      petId: 'b', mode: 'full_access', safetyLevel: 'relaxed', workdir: join(root, 'b'),
    });
  } finally {
    await hostA.close();
    await hostB.close();
  }
});

test('an aborted resident dispatch preserves a native review by id', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-resident-abort-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  let settleCalls = 0;
  const graphService = {
    readThreadState: async () => ({
      messages: [],
      pendingInterrupt: settleCalls > 0
        ? { interruptId: 'interrupt-pause', payload: { kind: 'human_review' as const, reviews: [] } }
        : null,
      acceptsResume: false,
      currentPlan: null,
    }),
    settleAbortedRun: async () => {
      settleCalls += 1;
      return {
        interruptId: 'interrupt-pause',
        payload: { kind: 'human_review' as const, reviews: [] },
      };
    },
  };
  const pet = await createStudioPetHost({
    petId: 'pet-aborted',
    petName: 'Aborted Pet',
    modelProfiles: createTestModelProfiles(),
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    capabilities: [],
    toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath),
    runtimeConfig,
    sessionStatePath: join(runtimeConfig.stateRoot, 'pet-aborted-sessions.json'),
    graphService: graphService as never,
    runAgentTurn: async () => ({ status: 'interrupted' as const }),
  });
  try {
    pet.resident.dispatch.dispatch({ kind: 'work', request: 'gets cancelled mid-delegation' });
    await waitFor(
      () => settleCalls > 0,
      'an aborted dispatch never asked the Runtime whether it paused',
    );
    // The dispatch source must not decide continuability differently from Chat:
    // the same unfinished delegation is announced by id either way.
    await waitFor(
      () => pet.resident.dispatch.getQueueSnapshot().state === 'waiting',
      'an aborted dispatch that left work behind did not enter waiting',
    );
  } finally {
    await pet.close();
  }
});

test('an aborted dispatch suspends on the review its settlement returned', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-resident-abort-settled-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  let settleCalls = 0;
  const graphService = {
    // Once the settlement has answered, the checkpoint is unreadable: the
    // dispatch must suspend from what the settlement already returned.
    readThreadState: async () => {
      if (settleCalls > 0) throw new Error('checkpoint unavailable');
      return { messages: [], pendingInterrupt: null, acceptsResume: false, currentPlan: null };
    },
    settleAbortedRun: async () => {
      settleCalls += 1;
      return {
        interruptId: 'interrupt-settled',
        payload: { kind: 'human_review' as const, reviews: [] },
      };
    },
  };
  const pet = await createStudioPetHost({
    petId: 'pet-abort-settled',
    petName: 'Abort Settled Pet',
    modelProfiles: createTestModelProfiles(),
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    capabilities: [],
    toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath),
    runtimeConfig,
    sessionStatePath: join(runtimeConfig.stateRoot, 'pet-abort-settled-sessions.json'),
    graphService: graphService as never,
    runAgentTurn: async () => ({ status: 'interrupted' as const }),
  });
  const lifecycle: Array<{ state: string; interruptId?: string; error?: string }> = [];
  pet.resident.dispatch.onDispatchLifecycle((event) => lifecycle.push({
    state: event.state,
    ...(event.pendingInterrupt ? { interruptId: event.pendingInterrupt.interruptId } : {}),
    ...(event.error ? { error: event.error } : {}),
  }));
  try {
    pet.resident.dispatch.dispatch({ kind: 'work', request: 'cancelled into a review', dispatchId: 'settled-dispatch' });
    await waitFor(
      () => lifecycle.some((event) => event.state === 'waiting' || event.state === 'failed'),
      'an aborted dispatch reported no terminal lifecycle',
    );
    assert.deepEqual(lifecycle.at(-1), { state: 'waiting', interruptId: 'interrupt-settled' });
  } finally {
    await pet.close();
  }
});

test('a stopped dispatch whose settlement fails still reports a runtime failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-resident-abort-failed-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const graphService = {
    readThreadState: async () => ({
      messages: [], pendingInterrupt: null, acceptsResume: false, currentPlan: null,
    }),
    settleAbortedRun: async () => {
      throw new Error('settlement unavailable');
    },
  };
  const pet = await createStudioPetHost({
    petId: 'pet-abort-failed',
    petName: 'Abort Failed Pet',
    modelProfiles: createTestModelProfiles(),
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    capabilities: [],
    toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath),
    runtimeConfig,
    sessionStatePath: join(runtimeConfig.stateRoot, 'pet-abort-failed-sessions.json'),
    graphService: graphService as never,
    runAgentTurn: async ({ setup }) => new Promise((_, reject) => {
      const signal = setup.input.signal!;
      const abort = () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }),
  });
  const messages: unknown[] = [];
  const source = peer(messages);
  await pet.interaction.connect(source);
  const lifecycle: string[] = [];
  pet.resident.dispatch.onDispatchLifecycle((event) => lifecycle.push(event.state));
  const events = () => messages.flatMap((message) => (
    (message as { type?: string }).type === 'event'
      ? [(message as { event: { type: string } }).event.type]
      : []
  ));
  try {
    pet.resident.dispatch.dispatch({ kind: 'work', request: 'stopped mid-run' });
    await waitFor(() => events().includes('run.started'), 'the dispatch never started');
    const started = messages.find((message) => (
      (message as { event?: { type?: string } }).event?.type === 'run.started'
    )) as { requestId: string };
    await pet.interaction.handle(source, { type: 'run.interrupt', requestId: started.requestId });
    await waitFor(() => lifecycle.includes('failed'), 'the dispatch never reported its failure');
    // Runtime observers see the same terminal state as lifecycle observers;
    // a stopped run is not left looking like it is still running.
    await waitFor(() => events().includes('error'), 'runtime observers never saw the run end');
    assert.deepEqual(events().filter((type) => type === 'error' || type === 'run.interrupted'), ['error']);
  } finally {
    await pet.close();
  }
});

test('a native review holds dispatch waiting without a resumability guess', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-resident-pause-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  let paused = false;
  // Resumability is deliberately reported as absent: admission must follow the
  // pending interrupt alone, never a resumability guess.
  const graphService = {
    readThreadState: async () => ({
      messages: [],
      pendingInterrupt: paused
        ? { interruptId: 'interrupt-pause', payload: { kind: 'human_review' as const, reviews: [] } }
        : null,
      acceptsResume: false,
      currentPlan: null,
    }),
  };
  const pet = await createStudioPetHost({
    petId: 'pet-paused',
    petName: 'Paused Pet',
    modelProfiles: createTestModelProfiles(),
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    capabilities: [],
    toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath),
    runtimeConfig,
    sessionStatePath: join(runtimeConfig.stateRoot, 'pet-paused-sessions.json'),
    graphService: graphService as never,
    runAgentTurn: async () => {
      paused = true;
      return { status: 'completed', reply: '' };
    },
  });

  try {
    assert.equal(pet.resident.dispatch.getQueueSnapshot().state, 'open');
    pet.resident.dispatch.dispatch({ kind: 'work', request: 'gets paused by a review' });
    await waitFor(
      () => pet.resident.dispatch.getQueueSnapshot().state === 'waiting',
      'resident dispatch queue did not enter waiting for an explicit task pause',
    );
    // Not 'blocked': that state was the resumability guess, which no longer
    // takes part in admission at all.
    assert.equal(pet.resident.dispatch.getQueueSnapshot().state, 'waiting');
  } finally {
    await pet.close();
  }
});

test('a refused connection cannot release the interactive client it was refused for', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-resident-refused-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const graphService = {
    readThreadState: async () => ({
      messages: [],
      pendingInterrupt: null,
      currentPlan: null,
    }),
    settleAbortedRun: async () => null,
  };
  const host = await createStudioPetHost({
    petId: 'pet-refused',
    petName: 'pet-refused',
    modelProfiles: createTestModelProfiles(),
    capabilities: [],
    toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath),
    runtimeConfig,
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    sessionStatePath: join(runtimeConfig.stateRoot, 'pet-refused-sessions.json'),
    graphService: graphService as never,
    runAgentTurn: async () => ({ status: 'completed', reply: 'done' }),
  });

  try {
    const holderMessages: unknown[] = [];
    const holder = peer(holderMessages);
    await host.interaction.connect(holder);

    const refused = peer([]);
    assert.throws(
      () => host.interaction.connect(refused),
      ResidentPetInteractionBusyError,
    );

    // The refused socket still closes, and its close runs disconnect. Only the
    // peer that holds the interaction may release it — otherwise the client
    // that got there first is silently detached by the one that was turned
    // away, and its next message is rejected as "not connected".
    await host.interaction.disconnect(refused);

    await host.interaction.handle(holder, {
      type: 'session.snapshot.get',
      requestId: 'still-connected',
    });
    assert.ok(holderMessages.some((message) => (
      (message as { type?: string }).type === 'session.snapshot.result'
    )));

    // The holder still owns the release.
    await host.interaction.disconnect(holder);
    const next = peer([]);
    host.interaction.connect(next);
    await host.interaction.disconnect(next);
  } finally {
    await host.close();
  }
});

test('interactive roots never inherit another dispatch invocation context', async () => {
  const { readPetInvocationContext, withPetInvocationContext } = await import('./petInvocationContext');
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-interaction-context-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const seen: unknown[] = [];
  const credentialInstances: string[] = [];
  const source = {
    environment: async (petId: string) => { credentialInstances.push(petId); return {}; },
  };
  const host = await createStudioPetHost({
    petId: 'interactive-pet', petName: 'Interactive', modelProfiles: createTestModelProfiles(),
    runtimeConfig, toolAuthorizationMode: 'full_access', autoAuthorizationSafetyLevel: 'strict',
    capabilities: [], toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath), sessionStatePath: runtimeConfig.tuiSessionPath,
    graphService: { readThreadState: async () => ({ messages: [], pendingInterrupt: null, acceptsResume: false, currentPlan: null }) } as never,
    runAgentTurn: async () => {
      seen.push(readPetInvocationContext());
      await resolvePetCredentialEnvironment(source);
      return { status: 'completed', reply: 'done' };
    },
  });
  const connection = peer([]);
  try {
    await host.interaction.connect(connection);
    await withPetInvocationContext({ petId: 'parent-pet', dispatchId: 'parent', scope: { namespace: 'channel', id: 'parent-channel' } }, async () => {
      await host.interaction.handle(connection, { type: 'chat_request', requestId: 'chat', message: 'independent conversation' });
      assert.equal(readPetInvocationContext()?.petId, 'parent-pet');
    });
    assert.deepEqual(seen, [undefined]);
    assert.deepEqual(credentialInstances, ['interactive-pet']);
    await host.interaction.disconnect(connection);
    await host.resident.dispatch.dispatch({ kind: 'work', request: 'headless turn', dispatchId: 'credential-dispatch' });
    await waitFor(() => credentialInstances.length === 2, 'dispatch did not resolve its credentials');
    assert.deepEqual(credentialInstances, ['interactive-pet', 'interactive-pet']);
  } finally { await host.close(); }
});

test('targeted dispatch survives a transient checkpoint read and fails visibly once its session is gone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-resident-target-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const petId = 'pet-target';
  const sessionId = `${petId}:abcdef12`;
  let readFails = false;
  let reviewing = false;
  const turns: string[] = [];
  const graphService = {
    readThreadState: async (setup: { input: { threadId: string } }) => {
      const isTarget = setup.input.threadId.endsWith(':abcdef12');
      if (isTarget && readFails) throw new Error('checkpoint unavailable');
      return {
        messages: [],
        pendingInterrupt: isTarget && reviewing
          ? { interruptId: 'interrupt-review', payload: { kind: 'human_review' as const, reviews: [] } }
          : null,
        acceptsResume: false,
        currentPlan: null,
      };
    },
  };
  const { runtime, resident } = await createStudioPetHost({
    petId,
    petName: 'Target Pet',
    modelProfiles: createTestModelProfiles(),
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    capabilities: [],
    toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath),
    runtimeConfig,
    sessionStatePath: join(runtimeConfig.stateRoot, 'pet-target-sessions.json'),
    graphService: graphService as never,
    runAgentTurn: async ({ request }) => {
      turns.push(request.kind === 'user_message' ? request.message : request.kind);
      return { status: 'completed', reply: '' };
    },
  });
  const context = readResidentPetRuntimeContext(runtime);
  const lifecycle: string[] = [];
  resident.dispatch.onDispatchLifecycle((event) => lifecycle.push(`${event.request}:${event.state}`));
  try {
    readFails = true;
    await resident.dispatch.dispatch({ kind: 'work', request: 'transient', session: { id: sessionId, create: true } });
    await waitFor(() => resident.dispatch.getQueueSnapshot().state === 'blocked', 'a failed target read did not block the gate');
    assert.deepEqual(lifecycle, ['transient:queued']);
    readFails = false;
    await context.coordinator.refreshState();
    await waitFor(() => lifecycle.includes('transient:completed'), 'retained work did not run after the next scan');
    assert.deepEqual(turns, ['transient']);

    reviewing = true;
    await resident.dispatch.dispatch({ kind: 'work', request: 'orphaned', session: { id: sessionId } });
    await waitFor(() => resident.dispatch.getQueueSnapshot().state === 'waiting', 'a reviewed target did not wait');
    await context.sessions.resumeSession(context.runtimeDeps.get(), sessionId);
    // No Host path deletes a session any more; drop the record the way an outside edit of the registry would.
    delete (context.sessions as unknown as { state: { sessions: Record<string, unknown> } }).state.sessions[sessionId];
    await context.coordinator.refreshState();
    await waitFor(() => lifecycle.includes('orphaned:failed'), 'work for a deleted session stayed parked');
    assert.equal(resident.dispatch.getQueueSnapshot().queuedDispatches, 0);
    assert.deepEqual(turns, ['transient']);
  } finally {
    await context.close();
  }
});

test('a dispatch reports its public reply as a non-terminal message, whichever session is on screen, and keeps tool calls to Agent Session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-dispatch-message-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const toolCalls = [{ id: 'c1', name: 'delegate_capability', args: { briefing: 'Inspect B.' } }];
  const host = await createStudioPetHost({
    petId: 'message-pet', petName: 'Message', modelProfiles: createTestModelProfiles(),
    runtimeConfig, toolAuthorizationMode: 'full_access', autoAuthorizationSafetyLevel: 'strict',
    capabilities: [], toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath), sessionStatePath: runtimeConfig.tuiSessionPath,
    graphService: { readThreadState: async () => ({ messages: [], pendingInterrupt: null, acceptsResume: false, currentPlan: null }) } as never,
    runAgentTurn: async ({ request, emitEvent }) => {
      emitEvent({ type: 'message.tool_calls', requestId: request.requestId, messageId: 'm1', text: '', toolCalls });
      emitEvent({ type: 'tool_call.settled', requestId: request.requestId, messageId: 'm1', callId: 'c1', status: 'completed' });
      emitEvent({ type: 'message.completed', requestId: request.requestId, messageId: 'm2', role: 'assistant', text: 'done' });
      return { status: 'completed', reply: 'done' };
    },
  });
  const lifecycle: PetDispatchLifecycleEvent[] = [];
  host.resident.dispatch.onDispatchLifecycle((event) => lifecycle.push(event));
  try {
    await host.resident.dispatch.dispatch({ kind: 'work', request: 'inspect', scope: { namespace: 'channel', id: 'ch-1' } });
    await waitFor(() => lifecycle.some(event => event.state === 'completed'), 'the dispatch did not complete');
    assert.deepEqual(lifecycle.map(event => event.state), ['queued', 'running', 'message', 'completed']);
    assert.deepEqual(lifecycle[2].message, { type: 'message.completed', messageId: 'm2', role: 'assistant', text: 'done' });
    assert.equal(lifecycle[2].scope?.id, 'ch-1');
  } finally { await host.close(); }
});

test('a dispatch fails through the conversation pipeline: a broken tool history resets the active session', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-dispatch-failure-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const { runtime, resident } = await createStudioPetHost({
    petId: 'failure-pet', petName: 'Failure', modelProfiles: createTestModelProfiles(),
    runtimeConfig, toolAuthorizationMode: 'full_access', autoAuthorizationSafetyLevel: 'strict',
    capabilities: [], toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath), sessionStatePath: runtimeConfig.tuiSessionPath,
    graphService: { readThreadState: async () => ({ messages: [], pendingInterrupt: null, acceptsResume: false, currentPlan: null }) } as never,
    runAgentTurn: async () => {
      throw new Error("An assistant message with 'tool_calls' must be followed by tool messages");
    },
  });
  const { sessions, close } = readResidentPetRuntimeContext(runtime);
  const before = sessions.getActiveSessionId('failure-pet');
  const lifecycle: PetDispatchLifecycleEvent[] = [];
  resident.dispatch.onDispatchLifecycle((event) => lifecycle.push(event));
  try {
    await resident.dispatch.dispatch({ kind: 'work', request: 'continue' });
    await waitFor(() => lifecycle.some(event => event.state === 'failed'), 'the dispatch did not fail');
    assert.match(lifecycle.at(-1)?.error ?? '', /must be followed by tool messages/);
    assert.notEqual(sessions.getActiveSessionId('failure-pet'), before);
  } finally { await close(); }
});

test('the Dispatch port returns scoped active, pending and settled facts without reading the Session Plan', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-dispatch-execution-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const releaseA = deferred();
  const releaseB = deferred();
  const { runtime, resident } = await createStudioPetHost({
    petId: 'snapshot-pet', petName: 'Snapshot', modelProfiles: createTestModelProfiles(),
    runtimeConfig, toolAuthorizationMode: 'full_access', autoAuthorizationSafetyLevel: 'strict',
    capabilities: [], toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath), sessionStatePath: runtimeConfig.tuiSessionPath,
    graphService: {
      readThreadState: async () => ({ messages: [], pendingInterrupt: null, acceptsResume: false, currentPlan: null }),
    } as never,
    runAgentTurn: async ({ request }) => {
      if (request.kind === 'user_message') {
        if (request.message === 'A') await releaseA.promise;
        if (request.message === 'B') await releaseB.promise;
      }
      return { status: 'completed', reply: 'official result' };
    },
  });
  const { sessions, close } = readResidentPetRuntimeContext(runtime);
  const { dispatch } = resident;
  const sessionId = sessions.getActiveSessionId('snapshot-pet');
  const scope = { namespace: 'channel', id: 'ch-1' };
  const target = { sessionId, scope };
  const queue = (id: string, channel = scope) => dispatch.dispatch({
    kind: 'work',
    request: id, dispatchId: id, session: { id: sessionId }, scope: channel, origin: { namespace: 'channel', id: `msg-${id}` },
  });
  const lifecycle: PetDispatchLifecycleEvent[] = [];
  dispatch.onDispatchLifecycle(event => { lifecycle.push(event); });
  try {
    await queue('A');
    await waitFor(() => lifecycle.some(event => event.dispatchId === 'A' && event.state === 'running'), 'A did not start');
    await queue('B');
    await queue('other', { ...scope, id: 'ch-2' });
    const current = dispatch.readExecution(target);
    assert.equal(current.active?.origin?.id, 'msg-A');
    assert.deepEqual(current.queued.map(item => item.origin?.id), ['msg-B']);
    assert.deepEqual(current.recent, []);
    assert.deepEqual(dispatch.readExecution({ ...target, sessionId: 'wrong' }), { queued: [], recent: [] });
    releaseA.resolve();
    await waitFor(() => lifecycle.some(event => event.dispatchId === 'B' && event.state === 'running'), 'B did not start');
    const next = dispatch.readExecution(target);
    assert.equal(next.active?.origin?.id, 'msg-B');
    assert.deepEqual(next.recent, [{ dispatchId: 'A', origin: { namespace: 'channel', id: 'msg-A' }, state: 'completed' }]);
  } finally {
    releaseA.resolve();
    releaseB.resolve();
    await close();
  }
});

test('exact Studio stop refuses stale targets, waits for settlement, and does not replace a review', async t => {
  for (const outcome of ['replace', 'stop-only', 'review', 'pending', 'pending-stop-only', 'replacement-error'] as const) {
    await t.test(outcome, async () => {
      const root = await mkdtemp(join(tmpdir(), 'pinpawo-resident-exact-stop-'));
      const runtimeConfig = buildHostRuntimeConfig(root);
      const started = deferred();
      const cancelled = deferred();
      const settling = deferred();
      const sessionId = 'pet-exact:00000001';
      const scope = { namespace: 'channel', id: 'channel-a' };
      const review = { interruptId: 'new-review', payload: { kind: 'human_review' as const, reviews: [] } };
      let pendingInterrupt: typeof review | null = null;
      let replacementPrepared = false;
      const starts: string[] = [];
      const pet = await createStudioPetHost({
        petId: 'pet-exact', petName: 'Exact Pet', modelProfiles: createTestModelProfiles(),
        toolAuthorizationMode: 'require_authorization', autoAuthorizationSafetyLevel: 'strict', capabilities: [],
        toolkitInventory: new HostToolkitInventoryStore(), checkpointer: new FileSaver(runtimeConfig.checkpointPath),
        runtimeConfig, sessionStatePath: join(runtimeConfig.stateRoot, 'pet-exact-sessions.json'),
        resolveInvocationContext: async ({ request }) => {
          if (request === 'next work') {
            replacementPrepared = true;
            if (outcome === 'replacement-error') throw new Error('replacement context unavailable');
          }
          return undefined;
        },
        graphService: {
          readThreadState: async () => ({ messages: [], pendingInterrupt, acceptsResume: !!pendingInterrupt, currentPlan: null }),
          settleAbortedRun: async () => {
            await settling.promise;
            return (pendingInterrupt = outcome === 'review' ? review : null);
          },
        } as never,
        runAgentTurn: async ({ request, setup }) => {
          const text = request.kind === 'user_message' ? request.message : 'resumed';
          starts.push(text);
          if (text !== 'old work') return { status: 'completed', reply: text };
          started.resolve();
          await new Promise<void>(resolve => {
            const signal = setup.input.signal!;
            if (signal.aborted) resolve();
            else signal.addEventListener('abort', () => resolve(), { once: true });
          });
          cancelled.resolve();
          return { status: 'interrupted' };
        },
      });
      const dispatch = pet.resident.dispatch;
      const events: string[] = [];
      dispatch.onDispatchLifecycle(event => events.push(event.dispatchId + ':' + event.state));
      const target = { sessionId, scope, dispatchId: 'old' };
      const replacement = { dispatchId: 'replacement', request: 'next work' };
      try {
        await dispatch.dispatch({ kind: 'work', request: 'old work', dispatchId: 'old', scope, session: { id: sessionId, create: true } });
        await started.promise;
        for (const stale of [
          { ...target, dispatchId: 'stale' }, { ...target, scope: { ...scope, id: 'other' } },
          { ...target, sessionId: 'pet-exact:00000002' },
        ]) {
          await assert.rejects(dispatch.dispatch({ kind: 'stop', target: stale, replacement }), { name: 'PetDispatchRefusedError' });
        }
        assert.deepEqual(starts, ['old work']);
        if (outcome === 'pending' || outcome === 'pending-stop-only') {
          await dispatch.dispatch({ kind: 'work', request: 'priority work', dispatchId: 'priority',
            scope, session: { id: sessionId }, delivery: 'priority' });
          await dispatch.dispatch({ kind: 'work', request: 'queued work', dispatchId: 'queued',
            scope, session: { id: 'pet-exact:00000002', create: true } });
          await assert.rejects(dispatch.dispatch({ kind: 'stop', target: { ...target, dispatchId: 'stale' } }),
            { name: 'PetDispatchRefusedError' });
          assert.deepEqual(dispatch.getQueueSnapshot().entries?.map(item => item.dispatchId), ['priority', 'queued']);
          assert.ok(!events.some(event => event.endsWith(':superseded')));
          const shouldReplace = outcome === 'pending';
          const stopped = dispatch.dispatch({ kind: 'stop', target, ...(shouldReplace ? { replacement } : {}) });
          await cancelled.promise;
          assert.equal(dispatch.getQueueSnapshot().queuedDispatches, 0, 'accepted stop discards earlier pending work');
          assert.ok(events.includes('queued:superseded'));
          assert.ok(events.includes('priority:superseded'));
          assert.equal(events.includes('replacement:queued'), false);
          assert.deepEqual(starts, ['old work']);
          settling.resolve();
          await stopped;
          if (shouldReplace) {
            await waitFor(() => events.includes('replacement:completed'), 'replacement did not start after stop');
            assert.ok(events.indexOf('old:interrupted') < events.indexOf('replacement:queued'));
          }
          assert.deepEqual(starts, shouldReplace ? ['old work', 'next work'] : ['old work']);
          return;
        }
        const result = dispatch.dispatch({ kind: 'stop', target, ...(outcome === 'stop-only' ? {} : { replacement }) });
        const verified = outcome === 'review' ? assert.rejects(result, /did not settle as interrupted/)
          : outcome === 'replacement-error' ? assert.rejects(result, /replacement context unavailable/) : result;
        await cancelled.promise;
        assert.deepEqual(starts, ['old work']);
        assert.equal(events.includes('replacement:queued'), false);
        assert.equal(replacementPrepared, false, 'replacement preparation cannot delay the stop');
        settling.resolve();
        await verified;
        if (outcome === 'replace') {
          await waitFor(() => events.includes('replacement:completed'), 'replacement did not complete');
          assert.ok(events.indexOf('old:interrupted') < events.indexOf('replacement:queued'));
          assert.deepEqual(starts, ['old work', 'next work']);
        } else {
          assert.deepEqual(starts, ['old work']);
          assert.equal(events.includes('replacement:queued'), false);
          if (outcome === 'review') assert.ok(events.includes('old:waiting'));
          if (outcome === 'replacement-error') assert.ok(events.includes('old:interrupted'));
        }
      } finally {
        settling.resolve();
        await pet.close();
      }
    });
  }
});
