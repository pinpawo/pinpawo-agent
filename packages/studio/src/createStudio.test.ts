import { withTestPetChannel } from './testing/petChannel';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PetDispatchRefusedError, type PetDispatchPort, type PetWorkDispatch, type PetDispatchCommand } from './dispatch/contracts';
import { type PetSessionPort } from 'pinpawo/host-runtime';

import { prepareStudio, type CreateStudioInput, type PreparedStudio } from './createStudio';
import { StudioPetError } from './pets/studioPets';
import { StudioPetUnavailableError, type StudioEvent, type StudioPlugin, type StudioPluginContext } from './studioContract';
import type { StudioPetRuntime } from './types';

type StudioPetBinding = {
  registration: { petId: string; name: string };
  dispatch: PetDispatchPort;
  sessions?: PetSessionPort;
};

/** A Studio whose Pets are the given live ports, each its own definition, created before Plugins start. */
async function createStudio(input: Omit<CreateStudioInput, 'definitions' | 'assemblePet'> & { pets: StudioPetBinding[] }) {
  const { pets, ...rest } = input;
  let prepared: PreparedStudio;
  prepared = prepareStudio({
    ...rest,
    plugins: withTestPetChannel(rest.plugins),
    definitions: pets.map(({ registration }) => ({ definitionId: registration.petId, name: registration.name })),
    assemblePet: async ({ petId }) => {
      const pet = pets.find(({ registration }) => registration.petId === petId)!;
      // A real resident Host resolves its admitted invocation context through
      // the composition port. This fake exercises that same boundary.
      const dispatch: PetDispatchPort = { ...pet.dispatch, dispatch: async (request) => {
        if (request.kind === 'work' && request.scope) await prepared.resolveInvocationContext({
          petId, request: request.request, ...(request.session ? { sessionId: request.session.id } : {}), scope: request.scope,
        });
        return pet.dispatch.dispatch(request);
      } };
      return { dispatch, ...(pet.sessions ? { sessions: pet.sessions } : {}), close: async () => undefined };
    },
  });
  await prepared.restorePets();
  for (const { registration } of pets) {
    await prepared.studio.pets.create({ channelId: 'one', petId: registration.petId, definitionId: registration.petId, name: registration.name });
  }
  await prepared.activatePlugins();
  return prepared.studio;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function binding(
  petId: string,
  run: (request: string) => void | Promise<void> = () => undefined,
): StudioPetBinding {
  const port: PetDispatchPort = {
    readExecution: () => ({ queued: [], recent: [] }),
    getQueueSnapshot: () => ({
      state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0,
    }),
    onQueueChange: () => () => undefined,
    onDispatchLifecycle: () => () => undefined,
    dispatch: async command => {
      if (command.kind === 'review') throw new StudioPetUnavailableError(petId);
      await run(command.request);
    },
  };
  return {
    registration: {
      petId,
      name: petId.toUpperCase(),
    },
    dispatch: port,
  };
}

test('Studio dispatches request-only input and returns no thread or continuation data', async () => {
  const seen: unknown[] = [];
  const events: unknown[] = [];
  const studio = await createStudio({
    studioId: 's1',
    pets: [binding('worker', (request) => {
      seen.push(request);
    })],
  });
  studio.subscribe((event) => { events.push(event); });

  const receipt = await studio.dispatch({ petId: 'worker', request: 'draft' });
  assert.deepEqual(seen, ['draft']);
  assert.deepEqual(Object.keys(receipt).sort(), ['invocationId', 'petId']);
  assert.equal('completion' in receipt, false);
  assert.equal('status' in receipt, false);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, [{
    eventId: (events[0] as { eventId: string }).eventId,
    type: 'dispatch.accepted',
    source: 'studio',
    occurredAt: (events[0] as { occurredAt: string }).occurredAt,
    payload: {
      invocationId: receipt.invocationId,
      petId: 'worker',
      request: 'draft',
      producer: 'studio',
    },
  }]);
  await studio.shutdown();
});

test('Studio routes resident dispatch lifecycle by Pet instance while preserving broadcast delivery', async (t) => {
  const lifecycleListeners = new Map<string, Parameters<PetDispatchPort['onDispatchLifecycle']>[0]>();
  const portFor = (petId: string): PetDispatchPort => ({
    readExecution: () => ({ queued: [], recent: [] }),
    getQueueSnapshot: () => ({
      state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0,
    }),
    onQueueChange: () => () => undefined,
    onDispatchLifecycle: (listener) => {
      lifecycleListeners.set(petId, listener);
      return () => {
        if (lifecycleListeners.get(petId) === listener) lifecycleListeners.delete(petId);
      };
    },
    dispatch: async command => {
      assert.ok(command.kind === 'work');
      const { request, dispatchId, origin } = command;
      assert.ok(dispatchId);
      const listener = lifecycleListeners.get(petId);
      listener?.({ dispatchId, request, state: 'queued' });
      listener?.({ dispatchId, request, requestId: 'host-1', state: 'running' });
      listener?.({ dispatchId, request, requestId: 'host-1', state: 'message', message: {
        type: 'message.completed', messageId: 'm1', role: 'assistant', text: 'draft ready',
      } });
      listener?.({
        dispatchId,
        request,
        requestId: 'host-1',
        state: 'failed',
        error: 'Connection error',
        origin,
      });
    },
  });
  const { studio, activatePlugins } = prepareStudio({
    studioId: 's1',
    definitions: [{ definitionId: 'worker', name: 'Worker' }],
    plugins: withTestPetChannel(),
    assemblePet: async ({ petId }) => ({ dispatch: portFor(petId), close: async () => undefined }),
  });
  t.after(() => studio.shutdown());
  const petIds = ['first-pet', 'second-pet'];
  for (const petId of petIds) {
    await studio.pets.create({ channelId: 'one', petId, definitionId: 'worker', name: petId.toUpperCase() });
  }
  await activatePlugins();

  const events: StudioEvent[] = [];
  studio.subscribe((event) => { events.push(event); });
  const scopedEvents = petIds.map(petId => {
    const seen: StudioEvent[] = [];
    studio.subscribe(event => { seen.push(event); }, { source: 'resident-pet', topic: petId });
    return seen;
  });

  const receipt = await studio.dispatch({ petId: 'first-pet', request: 'draft', scope: { namespace: 'channel', id: 'one' }, origin: { namespace: 'channel', id: 'source-a' } });
  await studio.dispatch({ petId: 'second-pet', request: 'review' });
  await new Promise<void>(resolve => setImmediate(resolve));

  const lifecycleTypes = ['dispatch.queued', 'dispatch.running', 'dispatch.message', 'dispatch.failed'];
  assert.deepEqual(scopedEvents.map(seen => seen.map(event => event.type)), petIds.map(() => lifecycleTypes));
  assert.deepEqual(events.map(({ type, source, topic }) => ({ type, source, topic })), petIds.flatMap(petId => [
    ...lifecycleTypes.map(type => ({ type, source: 'resident-pet', topic: petId })),
    { type: 'dispatch.accepted', source: 'studio', topic: undefined },
  ]));
  assert.deepEqual(scopedEvents, petIds.map(petId => events.filter(event => event.topic === petId)));
  assert.deepEqual((events[2]!.payload as { message?: unknown }).message, {
    type: 'message.completed', messageId: 'm1', role: 'assistant', text: 'draft ready',
  });
  assert.deepEqual(events[3]!.payload, {
    invocationId: receipt.invocationId,
    petId: 'first-pet',
    request: 'draft',
    requestId: 'host-1',
    error: 'Connection error',
    origin: { namespace: 'channel', id: 'source-a' },
  });
  await studio.shutdown();
  assert.equal(lifecycleListeners.size, 0);
});

test('Studio delegates queue ownership to each live Pet dispatch port', async () => {
  const events: string[] = [];
  const studio = await createStudio({
    studioId: 's1',
    pets: [
      binding('a', (request) => {
        events.push(request);
      }),
      binding('b', (request) => {
        events.push(request);
      }),
    ],
  });

  await studio.dispatch({ petId: 'a', request: 'a1' });
  await studio.dispatch({ petId: 'a', request: 'a2' });
  await studio.dispatch({ petId: 'b', request: 'b1' });
  assert.deepEqual(events, ['a1', 'a2', 'b1']);
  await studio.shutdown();
});

test('receipt echoes producer metadata while the Pet sees request text only', async () => {
  let portRequest: string | undefined;
  const studio = await createStudio({
    studioId: 's1',
    pets: [binding('worker', (request) => {
      portRequest = request;
    })],
  });
  const receipt = await studio.dispatch({
    petId: 'worker',
    request: 'work',
    metadata: { taskId: 'task-1' },
  });
  assert.equal(portRequest, 'work');
  assert.deepEqual(receipt.metadata, { taskId: 'task-1' });
  await studio.shutdown();
});

test('scoped context providers resolve from the snapshotted target and do not change idempotency', async () => {
  const seen: PetWorkDispatch[] = [];
  const targets: unknown[] = [];
  let resolves = 0;
  const worker = binding('worker');
  worker.dispatch = { ...worker.dispatch, dispatch: async (request) => { assert.ok(request.kind === 'work'); seen.push(request); } };
  const sections = [{ id: 'channel:collaboration', owner: 'channel', content: 'original A' }];
  const plugin: StudioPlugin = { name: 'channel', toolkits: [], contextNamespaces: ['channel'], start(context) {
    context.registerContextProvider('channel', async (target) => { targets.push(target); resolves++; return sections; });
  } };
  const studio = await createStudio({ studioId: 's1', pets: [worker], plugins: [plugin] });
  try {
    const scope = { namespace: 'channel', id: 'a' };
    const origin = { namespace: 'channel', id: 'source-a' };
    const session = { id: 'worker:00000001', create: true };
    const metadata = { nested: { value: 'original correlation' } };
    const attachments = [{ uri: 'artifact://workspace/session/image.png', title: 'Original image' }];
    const request = { petId: 'worker', request: 'work', idempotencyKey: 'key-a', metadata, scope, origin, session, attachments };
    const admitted = studio.dispatch(request);
    request.petId = 'other-pet';
    request.request = 'another message';
    request.idempotencyKey = 'key-b';
    metadata.nested.value = 'mutated correlation';
    attachments[0]!.uri = 'artifact://workspace/changed.png';
    attachments.push({ uri: 'artifact://workspace/extra.png', title: 'Late image' });
    scope.id = 'b';
    origin.id = 'source-b';
    session.id = 'worker:00000002';
    session.create = false;
    const receipt = await admitted;
    assert.deepEqual(receipt.metadata, { nested: { value: 'original correlation' } });
    assert.equal(seen[0]?.request, 'work');
    assert.equal(Object.hasOwn(seen[0]!, 'systemPromptSections'), false);
    assert.deepEqual(targets, [{ petId: 'worker', request: 'work', sessionId: 'worker:00000001', scope: { namespace: 'channel', id: 'a' } }]);
    assert.deepEqual(seen[0]?.scope, { namespace: 'channel', id: 'a' });
    assert.deepEqual(seen[0]?.origin, { namespace: 'channel', id: 'source-a' });
    assert.equal(seen[0]?.sourceMessageId, 'source-a');
    assert.deepEqual(seen[0]?.session, { id: 'worker:00000001', create: true });
    assert.deepEqual(seen[0]?.attachments, [{ uri: 'artifact://workspace/session/image.png', title: 'Original image' }]);
    const retried = await studio.dispatch({ petId: 'worker', request: 'ignored', idempotencyKey: 'key-a' });
    assert.equal(retried.invocationId, receipt.invocationId);
    assert.equal(seen.length, 1, 'the original idempotency key was reserved');
    assert.equal(resolves, 1);
    sections[0]!.content = 'updated';
    await studio.dispatch({ petId: 'worker', request: 'next', scope: { namespace: 'channel', id: 'a' }, session: { id: 'worker:00000001' } });
    assert.equal(resolves, 2, 'a new scoped invocation resolves context');
    assert.equal(Object.hasOwn(seen[1]!, 'systemPromptSections'), false);
    assert.equal(Object.hasOwn(seen[1]!, 'sourceMessageId'), false);
    await studio.dispatch({ petId: 'worker', request: 'ordinary artifact://workspace/text.png', session: { id: 'worker:00000001' },
      metadata: { sourceMessageId: 'untrusted', attachments: [{ uri: 'artifact://workspace/metadata.png' }] } });
    assert.equal(resolves, 2, 'an unscoped invocation does not resolve Plugin context');
    assert.equal(Object.hasOwn(seen[2]!, 'systemPromptSections'), false);
    assert.equal(Object.hasOwn(seen[2]!, 'sourceMessageId'), false);
    assert.equal(Object.hasOwn(seen[2]!, 'attachments'), false, 'metadata and request text do not become attachments');
    const other = { namespace: 'other', id: 'source' };
    await studio.dispatch({ petId: 'worker', request: 'other work', scope: { namespace: 'other', id: 'a' }, origin: other });
    assert.deepEqual(seen[3]?.origin, other);
    assert.equal(Object.hasOwn(seen[3]!, 'sourceMessageId'), false);
  } finally {
    await studio.shutdown();
  }
});

test('Studio rejects malformed explicit attachments before sending input to the Pet', async () => {
  let dispatched = false;
  const studio = await createStudio({ studioId: 'attachment-shape', pets: [binding('worker', () => { dispatched = true; })] });
  try {
    await assert.rejects(studio.dispatch({ petId: 'worker', request: 'Inspect.',
      attachments: [{ uri: 42 }] as never,
    }), /Invalid deliverables/);
    assert.equal(dispatched, false);
  } finally {
    await studio.shutdown();
  }
});

test('trusted interrupt delivery snapshots its explicit target and idempotency admits it only once', async () => {
  const seen: PetWorkDispatch[] = [];
  const worker = binding('worker');
  worker.dispatch = { ...worker.dispatch, dispatch: async request => { assert.ok(request.kind === 'work'); seen.push(request); } };
  const studio = await createStudio({ studioId: 'interrupt', pets: [worker] });
  try {
    for (const request of [
      { petId: 'worker', request: 'missing both', delivery: 'interrupt' as const },
      { petId: 'worker', request: 'missing scope', delivery: 'interrupt' as const, session: { id: 'worker:00000001' } },
      { petId: 'worker', request: 'missing session', delivery: 'interrupt' as const, scope: { namespace: 'channel', id: 'one' } },
    ]) await assert.rejects(studio.dispatch(request), /explicit session and scope/);
    assert.equal(seen.length, 0);
    const request: Parameters<typeof studio.dispatch>[0] = {
      petId: 'worker', request: 'new evidence', idempotencyKey: 'once', delivery: 'interrupt',
      session: { id: 'worker:00000001' }, scope: { namespace: 'channel', id: 'one' },
    };
    const pending = studio.dispatch(request);
    request.delivery = undefined;
    request.session!.id = 'worker:00000002';
    request.scope = { namespace: 'channel', id: 'two' };
    const receipt = await pending;
    const repeated = await studio.dispatch({ petId: 'worker', request: 'ignored retry', idempotencyKey: 'once' });
    assert.equal(repeated.invocationId, receipt.invocationId);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.delivery, 'interrupt');
    assert.deepEqual(seen[0]!.session, { id: 'worker:00000001' });
    assert.deepEqual(seen[0]!.scope, { namespace: 'channel', id: 'one' });
    assert.equal(seen[0]!.request, 'new evidence');
  } finally { await studio.shutdown(); }
});

test('provider registration has scoped ownership, cleanup and retryable errors', async () => {
  let channel!: StudioPluginContext;
  let other!: StudioPluginContext;
  let remove!: () => void;
  let calls = 0;
  const plugin: StudioPlugin = { name: 'channel', toolkits: [], contextNamespaces: ['channel'], start(context) {
    channel = context;
    remove = context.registerContextProvider('channel', async () => {
      calls++;
      if (calls === 1) throw new Error('temporarily unavailable');
      return [{ id: 'channel:test', content: 'owned' }];
    });
    assert.throws(() => context.registerContextProvider('channel', () => []), /already registered/);
  } };
  const foreign: StudioPlugin = { name: 'other', toolkits: [], start(context) { other = context; } };
  const studio = await createStudio({ studioId: 's1', pets: [binding('worker')], plugins: [plugin, foreign] });
  try {
    assert.throws(() => other.registerContextProvider('channel', () => []), /reserved/);
    const request = { petId: 'worker', request: 'work', idempotencyKey: 'retry', scope: { namespace: 'channel', id: 'a' }, session: { id: 'worker:00000001' } };
    await assert.rejects(other.dispatch(request), /cannot dispatch/);
    await assert.rejects(channel.dispatch(request), /temporarily unavailable/);
    await Promise.all([channel.dispatch(request), channel.dispatch(request)]);
    assert.equal(calls, 2, 'concurrent retry shares one provider resolution');
    remove();
    await assert.rejects(channel.dispatch({ ...request, idempotencyKey: 'new' }), /unavailable/);
    assert.throws(() => other.registerContextProvider('channel', () => []), /reserved/);
    const restore = channel.registerContextProvider('channel', () => []);
    await channel.dispatch({ ...request, idempotencyKey: 'after-restore' });
    restore();
  } finally {
    await studio.shutdown();
  }
});

test('idempotency returns the same receipt and invokes the port once', async () => {
  let calls = 0;
  let acceptedEvents = 0;
  const studio = await createStudio({
    studioId: 's1',
    pets: [binding('worker', () => {
      calls += 1;
    })],
  });
  studio.subscribe((event) => {
    if (event.type === 'dispatch.accepted') acceptedEvents += 1;
  });
  const request = { petId: 'worker', request: 'work', idempotencyKey: 'task-1' };
  const first = await studio.dispatch(request);
  const second = await studio.dispatch(request);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(first, second);
  assert.equal(calls, 1);
  assert.equal(acceptedEvents, 1);
  await studio.shutdown();
});

test('declined idle-only input emits no accepted event and does not consume the admission key', async (t) => {
  const pet = binding('worker');
  let attempts = 0;
  pet.dispatch.dispatch = async command => {
    assert.ok(command.kind === 'work');
    assert.equal(command.delivery, 'idle-only');
    if (++attempts === 1) throw new PetDispatchRefusedError();
  };
  const studio = await createStudio({ studioId: 'idle-only', pets: [pet] });
  t.after(() => studio.shutdown());
  const accepted: StudioEvent[] = [];
  studio.subscribe(event => { if (event.type === 'dispatch.accepted') accepted.push(event); });
  const request = { petId: 'worker', request: 'Head work', idempotencyKey: 'head-key',
    delivery: 'idle-only' as const, scope: { namespace: 'channel', id: 'one' }, session: { id: 'session-1' } };

  await assert.rejects(studio.dispatch(request), PetDispatchRefusedError);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(accepted.length, 0);
  const receipt = await studio.dispatch(request);
  assert.equal(await studio.dispatch(request), receipt);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(accepted.length, 1);
  assert.equal((accepted[0]!.payload as { invocationId: string }).invocationId, receipt.invocationId);
});

test('dispatch owns simultaneous admission deduplication and isolates producer keys', async () => {
  const gate = deferred();
  let calls = 0;
  const plugins: StudioPlugin[] = [];
  const receipts: Array<Promise<unknown>> = [];
  for (const name of ['channel', 'http']) plugins.push({ name, toolkits: [], start: context => {
    receipts.push(context.dispatch({ petId: 'worker', request: 'same text', idempotencyKey: 'same-key' }));
  } });
  const studio = await createStudio({ studioId: 's', plugins,
    pets: [binding('worker', async () => { calls++; await gate.promise; })] });
  const request = { petId: 'worker', request: 'work', idempotencyKey: 'concurrent' };
  const first = studio.dispatch(request);
  const second = studio.dispatch(request);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, 3, 'two producers are distinct, simultaneous retries share one port admission');
  gate.resolve();
  assert.equal(await first, await second);
  await Promise.all(receipts);
  await studio.shutdown();
});

test('dispatch rejects when the Pet cannot accept the input', async () => {
  const studio = await createStudio({
    studioId: 's1',
    pets: [binding('worker', () => {
      throw new Error('resident is closing');
    })],
  });
  await assert.rejects(
    () => studio.dispatch({ petId: 'worker', request: 'work' }),
    /resident is closing/,
  );
  await studio.shutdown();
});

test('listPets exposes only Studio registration metadata', async () => {
  const studio = await createStudio({
    studioId: 's1',
    pets: [binding('worker')],
  });
  assert.deepEqual(studio.listPets(), [{
    channelId: 'one',
    createdAt: (await studio.pets.get('worker'))!.createdAt,
    petId: 'worker',
    name: 'WORKER',
    definitionId: 'worker',
  }]);
  await studio.shutdown();
});

test('Plugin receives dispatch/event/hook context without a Pet runtime reference', async () => {
  let pluginContextKeys: string[] = [];
  let allocated: string[] = [];
  const receivedEvents: Array<[string, string]> = [];
  const plugin: StudioPlugin = {
    name: 'scheduler',
    toolkits: [],
    start: async (context) => {
      pluginContextKeys = Object.keys(context).sort();
      allocated = [context.allocateSessionId('worker'), context.allocateSessionId('worker')];
      context.subscribe((event) => {
        receivedEvents.push([event.type, event.source]);
      });
      context.notify({ type: 'schedule.ready' });
      await context.dispatch({ petId: 'worker', request: 'run' });
    },
  };
  const studio = await createStudio({
    studioId: 's1',
    pets: [binding('worker')],
    plugins: [plugin],
  });
  assert.deepEqual(pluginContextKeys, [
    'allocateSessionId',
    'clients',
    'dispatch',
    'hooks',
    'listDispatchQueues',
    'listPets',
    'models',
    'notify',
    'petSessions',
    'pets',
    'registerContextProvider',
    'storage',
    'subscribe',
  ]);
  // A reserved name only: each call is a new id for that Pet.
  assert.match(allocated[0]!, /^worker:/);
  assert.notEqual(allocated[0], allocated[1]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Activation is announced once, after every Plugin has started.
  assert.deepEqual(receivedEvents, [
    ['schedule.ready', 'scheduler'],
    ['dispatch.accepted', 'studio'],
    ['plugins.activated', 'studio'],
  ]);
  await studio.shutdown();
});

test('Plugin session access routes to the exact Pet and never to another', async () => {
  const calls: unknown[] = [];
  const sessions: PetSessionPort = {
    snapshot: async (sessionId) => { calls.push(['snapshot', sessionId]); return { sessionId } as never; },
    observe: async (sessionId) => { calls.push(['observe', sessionId]); return () => undefined; },
    review: async (sessionId, request) => { calls.push(['review', sessionId, request.requestId]); },
  };
  let access: StudioPluginContext['petSessions'] | undefined;
  const studio = await createStudio({
    studioId: 's1',
    pets: [{ ...binding('worker'), sessions }, binding('dispatch-only')],
    plugins: [{ name: 'http', toolkits: [], start: (context) => { access = context.petSessions; } }],
  });
  assert.ok(access);
  await access.snapshot('worker', 'worker:0000000a');
  await access.observe('worker', 'worker:0000000a', () => undefined);
  assert.equal('review' in access, false);
  assert.deepEqual(calls, [
    ['snapshot', 'worker:0000000a'],
    ['observe', 'worker:0000000a'],
  ]);
  // A native Session port alone never grants Studio admission.
  for (const petId of ['worker', 'dispatch-only', 'missing']) {
    await assert.rejects(studio.dispatch({
      kind: 'review', petId, sessionId: 'worker:0000000a', requestId: 'r', interruptId: 'i',
      value: { decisions: [{ interactionId: 'tool', selectedOptionId: 'approve' }] },
    }), StudioPetUnavailableError);
  }
  assert.equal(calls.length, 2);
  await assert.rejects(access.snapshot('dispatch-only', 's'), StudioPetUnavailableError);
  await assert.rejects(access.snapshot('missing', 's'), StudioPetUnavailableError);
  await studio.shutdown();
});

test('Studio sends work and review over the same resident port with distinct commands', async (t) => {
  const worker = binding('worker');
  const received: PetDispatchCommand[] = [];
  worker.dispatch.dispatch = async command => { received.push(command); };
  const studio = await createStudio({ studioId: 'dispatch-commands', pets: [worker] });
  t.after(() => studio.shutdown());

  const work = await studio.dispatch({ petId: 'worker', request: 'prepare report' });
  const value = { decisions: [{ interactionId: 'tool', selectedOptionId: 'approve' }] };
  const admission = studio.dispatch({
    kind: 'review', petId: 'worker', sessionId: 'worker:00000001', requestId: 'answer', interruptId: 'pause', value,
  });
  value.decisions[0]!.selectedOptionId = 'reject';
  const review = await admission;

  assert.notEqual(work.invocationId, review.invocationId);
  assert.deepEqual(received, [
    { kind: 'work', request: 'prepare report', dispatchId: work.invocationId },
    { kind: 'review', sessionId: 'worker:00000001', dispatchId: review.invocationId,
      answer: { requestId: 'answer', interruptId: 'pause', value: { decisions: [{ interactionId: 'tool', selectedOptionId: 'approve' }] } } },
  ]);
});

test('prepared Studio does not start Plugins until the Host activates them', async () => {
  const events: string[] = [];
  const prepared = prepareStudio({
    studioId: 's1',
    definitions: [],
    assemblePet: async () => { throw new Error('no Pets'); },
    plugins: [{
      name: 'http',
      toolkits: [],
      start: () => { events.push('http:start'); },
      stop: () => { events.push('http:stop'); },
    }],
  });

  assert.deepEqual(events, []);
  await prepared.activatePlugins();
  await prepared.activatePlugins();
  assert.deepEqual(events, ['http:start']);
  await prepared.studio.shutdown();
  assert.deepEqual(events, ['http:start', 'http:stop']);
});

test('Studio core event bus preserves per-subscriber order without cross-subscriber blocking', async () => {
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const slowDeliveryComplete = deferred();
  const fastDeliveryComplete = deferred();
  const slowEvents: string[] = [];
  const fastEvents: string[] = [];
  const slowSubscriber: StudioPlugin = {
    name: 'slow-subscriber',
    toolkits: [],
    start: (context) => {
      context.subscribe(async (event) => {
        if (event.source !== 'publisher') return;
        slowEvents.push(`${event.source}:${event.type}`);
        if (event.type === 'event.first') {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        if (event.type === 'event.second') slowDeliveryComplete.resolve();
      });
    },
  };
  const fastSubscriber: StudioPlugin = {
    name: 'fast-subscriber',
    toolkits: [],
    start: (context) => {
      context.subscribe((event) => {
        if (event.source !== 'publisher') return;
        fastEvents.push(`${event.source}:${event.type}`);
        if (event.type === 'event.second') fastDeliveryComplete.resolve();
      });
    },
  };
  const publisher: StudioPlugin = {
    name: 'publisher',
    toolkits: [],
    start: (context) => {
      context.notify({ type: 'event.first' });
      context.notify({ type: 'event.second' });
    },
  };
  const studio = await createStudio({
    studioId: 's1',
    pets: [binding('worker')],
    plugins: [slowSubscriber, fastSubscriber, publisher],
  });

  await firstStarted.promise;
  await fastDeliveryComplete.promise;
  assert.deepEqual(slowEvents, ['publisher:event.first']);
  assert.deepEqual(fastEvents, ['publisher:event.first', 'publisher:event.second']);
  releaseFirst.resolve();
  await slowDeliveryComplete.promise;
  assert.deepEqual(slowEvents, ['publisher:event.first', 'publisher:event.second']);
  assert.deepEqual(fastEvents, ['publisher:event.first', 'publisher:event.second']);
  await studio.shutdown();
});

test('Studio releases event subscriptions with their Plugin lifecycle owner', async () => {
  let subscriberStopped = false;
  let deliveryAfterStop = false;
  const pluginEvents: string[] = [];
  const studioEvents: string[] = [];
  let publisherContext: Parameters<StudioPlugin['start']>[0] | undefined;
  const publisher: StudioPlugin = {
    name: 'publisher',
    toolkits: [],
    start: (context) => {
      publisherContext = context;
    },
    stop: () => {
      publisherContext?.notify({ type: 'publisher.stopping', topic: 'one' });
    },
  };
  const subscriber: StudioPlugin = {
    name: 'subscriber',
    toolkits: [],
    start: (context) => {
      // Intentionally do not keep or invoke the returned unsubscribe function.
      context.subscribe(() => {
        if (subscriberStopped) deliveryAfterStop = true;
      });
      context.subscribe(event => {
        pluginEvents.push(event.type);
        if (subscriberStopped) deliveryAfterStop = true;
      }, { source: 'publisher', topic: 'one' });
    },
    stop: () => {
      subscriberStopped = true;
    },
  };
  const studio = await createStudio({
    studioId: 's1',
    pets: [binding('worker')],
    plugins: [publisher, subscriber],
  });
  studio.subscribe(event => { studioEvents.push(event.type); }, { source: 'publisher', topic: 'one' });
  publisherContext!.notify({ type: 'publisher.other-topic', topic: 'two' });
  publisherContext!.notify({ type: 'publisher.ready', topic: 'one' });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(pluginEvents, ['publisher.ready']);
  assert.deepEqual(studioEvents, ['publisher.ready']);
  await studio.shutdown();
  assert.equal(deliveryAfterStop, false);
  assert.deepEqual(pluginEvents, ['publisher.ready']);
  assert.deepEqual(studioEvents, ['publisher.ready', 'publisher.stopping']);
});

test('Studio shutdown does not wait for a stalled event subscriber', async () => {
  const handlerStarted = deferred();
  const neverSettles = new Promise<void>(() => undefined);
  const subscriber: StudioPlugin = {
    name: 'subscriber',
    toolkits: [],
    start: (context) => {
      context.subscribe(async () => {
        handlerStarted.resolve();
        await neverSettles;
      });
    },
  };
  const publisher: StudioPlugin = {
    name: 'publisher',
    toolkits: [],
    start: (context) => {
      context.notify({ type: 'event.stalled' });
    },
  };
  const studio = await createStudio({
    studioId: 's1',
    pets: [binding('worker')],
    plugins: [subscriber, publisher],
  });

  await handlerStarted.promise;
  await studio.shutdown();
});

test('Plugin startup failure rolls back already-started Plugins', async () => {
  const events: string[] = [];
  const first: StudioPlugin = {
    name: 'first',
    toolkits: [],
    start: () => {
      events.push('first:start');
    },
    stop: () => {
      events.push('first:stop');
    },
  };
  const second: StudioPlugin = {
    name: 'second',
    toolkits: [],
    start: () => {
      events.push('second:start');
      throw new Error('boom');
    },
    stop: () => {
      events.push('second:stop');
    },
  };
  await assert.rejects(() => createStudio({
    studioId: 's1',
    pets: [binding('worker')],
    plugins: [first, second],
  }), /boom/);
  assert.deepEqual(events, ['first:start', 'second:start', 'second:stop', 'first:stop']);
});

test('shutdown rejects new dispatches without owning accepted Pet execution', async () => {
  const studio = await createStudio({
    studioId: 's1',
    pets: [binding('worker')],
  });
  await studio.dispatch({ petId: 'worker', request: 'accepted' });
  await studio.shutdown();
  await assert.rejects(
    () => studio.dispatch({ petId: 'worker', request: 'too late' }),
    /already shut down/,
  );
});

test('Plugins read model profiles through context.models, and a Studio without them refuses', async () => {
  const endpoint = { profileId: 'small', baseUrl: 'https://models.test/v1', apiKey: 'k', model: 'small-1' };
  let models: StudioPluginContext['models'] | undefined;
  const plugin: StudioPlugin = { name: 'reader', toolkits: [], start: (context) => { models = context.models; } };
  const studio = await createStudio({
    studioId: 'models', pets: [binding('worker')], plugins: [plugin],
    models: { resolve: (profileId) => ({ ...endpoint, profileId: profileId ?? endpoint.profileId }) },
  });
  assert.deepEqual(models?.resolve(), endpoint);
  assert.equal(models?.resolve('other').profileId, 'other');
  await studio.shutdown();

  const bare = await createStudio({ studioId: 'bare', pets: [binding('worker')], plugins: [plugin] });
  assert.throws(() => models!.resolve(), /has no model profiles/);
  await bare.shutdown();
});

/** Pets assembled from definitions: every assemble call and close is recorded. */
function instanceStudio(input: { storage?: CreateStudioInput['storage']; failAssemble?: (petId: string) => boolean } = {}) {
  const assembled: string[] = [];
  const closed: string[] = [];
  const dispatched: Array<[string, string]> = [];
  const prepared = prepareStudio({
    studioId: 'instances',
    plugins: withTestPetChannel(),
    ...(input.storage ? { storage: input.storage } : {}),
    definitions: [{ definitionId: 'developer', name: 'Developer' }, { definitionId: 'reviewer', name: 'Reviewer' }],
    assemblePet: async ({ petId }): Promise<StudioPetRuntime> => {
      if (input.failAssemble?.(petId)) throw new Error(`cannot assemble ${petId}`);
      assembled.push(petId);
      const { dispatch } = binding(petId, (request) => { dispatched.push([petId, request]); });
      return { dispatch, close: async () => { closed.push(petId); } };
    },
  });
  return { prepared, studio: prepared.studio, assembled, closed, dispatched };
}

test('two Pets from one definition are separate: own runtime, own address', async () => {
  const { prepared, studio, assembled, dispatched } = instanceStudio();
  await prepared.activatePlugins();
  await studio.pets.create({ channelId: 'one', petId: 'dev-a', definitionId: 'developer', name: 'Dev' });
  await studio.pets.create({ channelId: 'one', petId: 'dev-b', definitionId: 'developer', name: 'Dev' });
  assert.deepEqual(assembled, ['dev-a', 'dev-b']);
  assert.deepEqual(studio.listPets().map(({ createdAt, ...pet }) => { assert.ok(createdAt); return pet; }), [
    { channelId: 'one', petId: 'dev-a', name: 'Dev', definitionId: 'developer' },
    { channelId: 'one', petId: 'dev-b', name: 'Dev', definitionId: 'developer' },
  ]);
  await studio.dispatch({ petId: 'dev-b', request: 'only b' });
  assert.deepEqual(dispatched, [['dev-b', 'only b']]);
  await assert.rejects(studio.dispatch({ petId: 'developer', request: 'by definition' }), (error: unknown) => (
    error instanceof StudioPetError && error.code === 'not_found'
  ));
  await studio.shutdown();
});

test('Pet creation checks the id, the definition and uniqueness, and retains a closed identity when assembly fails', async () => {
  let fail = true;
  const { prepared, studio } = instanceStudio({ failAssemble: () => fail });
  await prepared.activatePlugins();
  const code = (expected: string) => (error: unknown) => error instanceof StudioPetError && error.code === expected;
  await assert.rejects(studio.pets.create({ channelId: 'one', petId: 'bad id', definitionId: 'developer', name: 'X' }), code('invalid'));
  await assert.rejects(studio.pets.create({ channelId: 'one', petId: 'x', definitionId: 'ghost', name: 'X' }), code('invalid'));
  await assert.rejects(studio.pets.create({ channelId: 'one', petId: 'x', definitionId: 'developer', name: ' ' }), code('invalid'));
  await assert.rejects(studio.pets.create({ channelId: 'one', petId: 'x', definitionId: 'developer', name: 'X' }), /cannot assemble x/);
  assert.ok((await studio.pets.get('x'))?.closedAt);
  assert.deepEqual(studio.listPets(), []);
  fail = false;
  await assert.rejects(studio.pets.create({ channelId: 'one', petId: 'x', definitionId: 'developer', name: 'X' }), code('exists'));
  await assert.rejects(studio.pets.create({ channelId: 'one', petId: 'x', definitionId: 'reviewer', name: 'Y' }), code('exists'));
  assert.deepEqual(studio.pets.definitions().map(({ definitionId }) => definitionId), ['developer', 'reviewer']);
  await studio.shutdown();
});

test('renaming changes the display name everywhere and publishes it', async () => {
  const { prepared, studio } = instanceStudio();
  const events: string[] = [];
  studio.subscribe((event) => { if (event.type.startsWith('pet.')) events.push(event.type); });
  await prepared.activatePlugins();
  await studio.pets.create({ channelId: 'one', petId: 'dev', definitionId: 'developer', name: 'Dev' });
  const renamed = await studio.pets.rename('dev', 'Developer One');
  assert.equal(renamed.name, 'Developer One');
  assert.equal(studio.listPets()[0]!.name, 'Developer One');
  assert.equal((await studio.pets.get('dev'))?.name, 'Developer One');
  await assert.rejects(studio.pets.rename('nobody', 'X'), (error: unknown) => (
    error instanceof StudioPetError && error.code === 'not_found'
  ));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(events, ['pet.created', 'pet.renamed']);
  await studio.shutdown();
});

test('lifecycle events a Pet emits while its runtime closes still reach Studio', async () => {
  const seen: string[] = [];
  const prepared = prepareStudio({
    studioId: 'closing',
    plugins: withTestPetChannel(),
    definitions: [{ definitionId: 'developer', name: 'Developer' }],
    assemblePet: async ({ petId }): Promise<StudioPetRuntime> => {
      const listeners = new Set<Parameters<PetDispatchPort['onDispatchLifecycle']>[0]>();
      const { dispatch } = binding(petId);
      return {
        dispatch: {
          ...dispatch,
          onDispatchLifecycle: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        },
        close: async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
          for (const listener of listeners) {
            listener({ state: 'completed', dispatchId: 'last', request: 'r', reply: 'done' } as Parameters<typeof listener>[0]);
          }
        },
      };
    },
  });
  prepared.studio.subscribe((event) => { seen.push(event.type); });
  await prepared.activatePlugins();
  await prepared.studio.pets.create({ channelId: 'one', petId: 'dev', definitionId: 'developer', name: 'Dev' });
  await prepared.studio.shutdown();
  assert.ok(seen.includes('dispatch.completed'), seen.join(','));
});

test('a restarted Studio assembles the same Pets once', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'studio-pets-restart-'));
  const storage = { kind: 'sqlite' as const, path: path.join(root, 'studio.sqlite') };
  try {
    const first = instanceStudio({ storage });
    await first.prepared.activatePlugins();
    await first.studio.pets.create({ channelId: 'one', petId: 'dev-a', definitionId: 'developer', name: 'A' });
    await first.studio.pets.create({ channelId: 'one', petId: 'dev-b', definitionId: 'developer', name: 'B' });
    await first.studio.pets.create({ channelId: 'one', petId: 'rev', definitionId: 'reviewer', name: 'R' });
    await first.studio.shutdown();
    assert.deepEqual(first.closed.sort(), ['dev-a', 'dev-b', 'rev']);

    const second = instanceStudio({ storage });
    await second.prepared.restorePets();
    await second.prepared.activatePlugins();
    assert.deepEqual(second.assembled, ['dev-a', 'dev-b', 'rev']);
    assert.deepEqual(second.studio.listPets().map(({ petId }) => petId), ['dev-a', 'dev-b', 'rev']);
    await second.studio.dispatch({ petId: 'dev-a', request: 'continue' });
    assert.deepEqual(second.dispatched, [['dev-a', 'continue']]);
    await second.studio.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a Studio refuses to start when a Pet names a definition it no longer lists', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'studio-pets-definition-'));
  const storage = { kind: 'sqlite' as const, path: path.join(root, 'studio.sqlite') };
  try {
    const first = instanceStudio({ storage });
    await first.prepared.activatePlugins();
    await first.studio.pets.create({ channelId: 'one', petId: 'rev', definitionId: 'reviewer', name: 'R' });
    await first.studio.shutdown();

    const narrowed = prepareStudio({
      studioId: 'instances', storage,
      plugins: withTestPetChannel(),
      definitions: [{ definitionId: 'developer', name: 'Developer' }],
      assemblePet: async () => { throw new Error('not reached'); },
    });
    await assert.rejects(narrowed.restorePets(), /Pet "rev" uses definition "reviewer"/);
    await narrowed.studio.shutdown();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test('trusted provider context snapshots request, sections and hint without changing legacy results', async () => {
  const supplied = { systemPromptSections: [{ id: 'shared', content: 'announcement marker' }],
    hint: { source: 'domain', instruction: 'instruction marker', focus: 'focus marker' } };
  const targets: unknown[] = [];
  const prepared = prepareStudio({ studioId: 'provider-snapshot', definitions: [],
    assemblePet: async () => { throw new Error('unused'); },
    plugins: [{ name: 'domain', toolkits: [], contextNamespaces: ['domain'], start(context) {
      context.registerContextProvider('domain', target => { targets.push(target); return supplied; });
    } }],
  });
  try {
    await prepared.activatePlugins();
    const target = { petId: 'worker', sessionId: 'worker:00000001', scope: { namespace: 'domain', id: 'one' }, request: 'request marker' };
    const pending = prepared.resolveInvocationContext(target);
    target.request = 'later request';
    target.scope.id = 'later scope';
    const snapshot = await pending;
    supplied.hint.focus = 'later focus';
    supplied.systemPromptSections[0]!.content = 'later announcement';
    assert.deepEqual(targets[0], { petId: 'worker', sessionId: 'worker:00000001', scope: { namespace: 'domain', id: 'one' }, request: 'request marker' });
    assert.ok(Object.isFrozen(targets[0]) && Object.isFrozen((targets[0] as typeof target).scope));
    assert.deepEqual(snapshot, { systemPromptSections: [{ id: 'shared', content: 'announcement marker' }],
      hint: { source: 'domain', instruction: 'instruction marker', focus: 'focus marker' } });
    assert.ok(Object.isFrozen(snapshot));
    // Composition callers predating request-aware providers remain valid.
    await prepared.resolveInvocationContext({ petId: 'worker', scope: { namespace: 'domain', id: 'one' } });
    assert.equal(Object.hasOwn(targets[1] as object, 'request'), false);
  } finally { await prepared.studio.shutdown(); }
});


test('Pet ownership rejects missing Channels and permanent removal retains identity without restoring runtime', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'studio-pets-close-'));
  const storage = { kind: 'sqlite' as const, path: path.join(root, 'studio.sqlite') };
  try {
    const first = instanceStudio({ storage });
    await first.prepared.activatePlugins();
    await assert.rejects(first.studio.pets.create({ channelId: 'missing', petId: 'dev', definitionId: 'developer', name: 'Dev' }), /Unknown test Channel/);
    assert.equal(await first.studio.pets.get('dev'), undefined);
    await first.studio.pets.create({ channelId: 'one', petId: 'dev', definitionId: 'developer', name: 'Dev' });
    const closed = await first.studio.pets.removeInstance('dev', { confirmStop: true });
    assert.equal(closed.channelId, 'one');
    assert.ok(closed.removedAt);
    assert.deepEqual(first.closed, ['dev']);
    assert.deepEqual(first.studio.listPets(), []);
    await first.studio.pets.removeInstance('dev', { confirmStop: true });
    assert.deepEqual(first.closed, ['dev'], 'permanent removal is idempotent');
    await assert.rejects(first.studio.dispatch({ petId: 'dev', request: 'closed' }));
    await assert.rejects(first.studio.pets.create({ channelId: 'one', petId: 'dev', definitionId: 'developer', name: 'New' }), /already exists/);
    await first.studio.shutdown();
    const second = instanceStudio({ storage });
    await second.prepared.restorePets();
    assert.deepEqual(second.assembled, []);
    assert.equal((await second.studio.pets.get('dev'))?.removedAt, closed.removedAt);
    await second.studio.shutdown();
  } finally { await rm(root, { recursive: true, force: true }); }
});
