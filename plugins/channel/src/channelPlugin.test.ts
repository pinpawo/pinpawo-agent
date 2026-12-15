import assert from 'node:assert/strict';
import test from 'node:test';
import { createStudioStorage, type StudioDispatchRequest, type StudioEvent, type StudioEventInput, type StudioPluginContext } from '@pinpawo/studio-core';
import type { StudioHttpRoute, StudioHttpRoutesHook } from '@pinpawo-plugin/studio-http';
import { createChannelPlugin, type ChannelWorking } from './channelPlugin';
import { ChannelAccessError } from './channelService';

test('messages retain references and mentions without dispatching a Pet', async (t) => {
  const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
  t.after(() => storage.close());
  const dispatched: StudioDispatchRequest[] = [];
  const notified: StudioEventInput[] = [];
  const live: ReturnType<StudioPluginContext['listPets']> = [];
  const removeInstance = async (petId: string) => { const index = live.findIndex(pet => pet.petId === petId); if (index >= 0) live.splice(index, 1); };
  const plugin = createChannelPlugin({ httpRoute: false });
  const context = {
    dispatch: async (request: StudioDispatchRequest) => {
      dispatched.push(request);
      return { petId: request.petId, invocationId: `dispatch-${dispatched.length}` };
    },
    allocateSessionId: () => 'writer-session',
    registerContextProvider: () => () => undefined,
    notify: (event: StudioEventInput) => { notified.push(event); },
    subscribe: () => () => undefined,
    listPets: () => live,
    pets: { removeInstance, get: async (petId: string) => live.find(pet => pet.petId === petId) } as unknown as StudioPluginContext['pets'],
    clients: { get: async (clientId: string) => ({ clientId, label: clientId }) },
    storage: { dialect: 'sqlite', open: (migrations: Parameters<typeof storage.open>[1]) => storage.open('channel', migrations) },
    hooks: { expose: () => () => undefined },
    models: { resolve: () => { throw new Error('No model is used by this dispatch test.'); } },
  } as unknown as StudioPluginContext;
  await plugin.start!(context);
  t.after(() => plugin.stop?.());

  const owner = { kind: 'human' as const, id: 'owner' };
  const former = { kind: 'human' as const, id: 'former' };
  const channelId = (await plugin.service.createChannel(owner, { title: 'Images', pets: [] })).channel.channelId;
  live.push({ petId: 'writer', name: 'Writer', definitionId: 'writer', channelId, createdAt: new Date().toISOString() });
  await plugin.service.addMember(owner, channelId, former);
  const original = await plugin.sendMessage(channelId, { body: 'Previously shared images.', deliverables: [
    { uri: 'artifact://workspace/shared.png', title: 'Old shared title' },
    { uri: 'artifact://workspace/reply.png', title: 'Reply image' },
  ] }, former);
  assert.equal(dispatched.length, 0);
  await plugin.service.removeMember(owner, channelId, former);

  const current = [{ uri: 'artifact://workspace/current.png', title: 'Current image' },
    { uri: 'artifact://workspace/shared.png', title: 'Current shared title' }];
  const mentioned = await plugin.sendMessage(channelId, {
    body: 'Inspect the current image and the replied images.', replyTo: original.message.messageId,
    mentions: [{ participantId: 'pet:writer' }], deliverables: current,
  }, owner);
  assert.deepEqual(mentioned.message.deliverables, current);
  assert.equal(mentioned.message.replyTo, original.message.messageId);
  assert.deepEqual(mentioned.message.mentions.map(item => item.participantId), ['pet:writer']);
  assert.equal(dispatched.length, 0);

  const other = (await plugin.service.createChannel(owner, { title: 'Other', pets: [] })).channel.channelId;
  const otherMessage = (await plugin.sendMessage(other, { body: 'Elsewhere.', deliverables: current }, owner)).message;
  const messageEvents = notified.filter(event => event.type === 'channel.message.created');
  assert.deepEqual(messageEvents.map(event => event.topic), [channelId, channelId, other]);
  assert.deepEqual(messageEvents.map(event => (event.payload as { messageId: string }).messageId), [
    original.message.messageId, mentioned.message.messageId, otherMessage.messageId,
  ]);
  assert.ok(notified.filter(event => event.type !== 'channel.message.created').every(event => event.topic === undefined));
  await assert.rejects(plugin.sendMessage(channelId, { body: 'Wrong reply.', replyTo: otherMessage.messageId,
    mentions: [{ participantId: 'pet:writer' }],
  }, owner), /does not exist in this Channel/);
  await assert.rejects(plugin.sendMessage(channelId, { body: 'Former member cannot send.',
    mentions: [{ participantId: 'pet:writer' }], deliverables: current,
  }, former), ChannelAccessError);
  await assert.rejects(plugin.sendMessage(channelId, { body: 'Unknown target.',
    mentions: [{ participantId: 'pet:missing' }], deliverables: current,
  }, owner));
  assert.equal(dispatched.length, 0);

  // The Head can identify a committed source; it cannot rewrite it or fetch another Channel.
  const signal = new AbortController().signal;
  await assert.rejects(plugin.head.dispatch(channelId, 'writer', otherMessage.messageId, signal), /does not exist in this Channel/);
  await assert.rejects(plugin.head.dispatch(other, 'writer', otherMessage.messageId, signal), ChannelAccessError);
  assert.equal(dispatched.length, 0);
  await plugin.head.dispatch(channelId, 'writer', mentioned.message.messageId, signal);
  assert.equal(dispatched.length, 1);
  const request = dispatched[0]!;
  assert.equal(request.petId, 'writer');
  assert.equal(request.signal, signal);
  assert.equal(request.delivery, 'idle-only');
  assert.deepEqual(request.origin, { namespace: 'channel', id: mentioned.message.messageId });
  assert.deepEqual(request.scope, { namespace: 'channel', id: channelId });
  assert.equal(request.idempotencyKey, JSON.stringify(['head-dispatch', channelId, 'writer', mentioned.message.messageId]));
  assert.equal(request.session?.id, 'writer-session');
  assert.deepEqual(JSON.parse(request.request.split('\n').slice(1, -1).join('\n')), {
    type: 'channel_message', version: 1, message: mentioned.message, referencedMessage: original.message,
  });
  assert.deepEqual(request.attachments, [current[0], ...original.message.deliverables!]);

  const priority = (await plugin.sendMessage(channelId, {
    body: 'Check this one first.', replyTo: original.message.messageId, deliverables: current,
  }, owner)).message;
  await assert.rejects(plugin.head.dispatch(channelId, 'writer', priority.messageId, signal, 'stale', true), ChannelAccessError);
  await assert.rejects(plugin.head.dispatch(channelId, 'writer', original.message.messageId, signal, 'writer-session', true), ChannelAccessError);
  await plugin.head.dispatch(channelId, 'writer', priority.messageId, signal, 'writer-session', true);
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1]!.delivery, 'priority');
  assert.deepEqual(dispatched[1]!.attachments, request.attachments);
  assert.deepEqual(JSON.parse(dispatched[1]!.request.split('\n').slice(1, -1).join('\n')), {
    type: 'channel_message', version: 1, message: priority, referencedMessage: original.message,
  });
});

test('a Pet works in a Channel only while its run there is running, and context reads say so', async (t) => {
  const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
  t.after(() => storage.close());
  const notified: Array<{ type: string; payload?: unknown }> = [];
  const listeners: Array<(event: StudioEvent) => unknown> = [];
  const routes = new Map<string, StudioHttpRoute>();
  const live: ReturnType<StudioPluginContext['listPets']> = [];
  const removeInstance = async (petId: string) => { const index = live.findIndex(pet => pet.petId === petId); if (index >= 0) live.splice(index, 1); };
  const plugin = createChannelPlugin();
  const context: StudioPluginContext = {
    dispatch: async () => { throw new Error('not used'); },
    registerContextProvider: () => () => undefined,
    allocateSessionId: () => 'unused',
    notify: (event) => { notified.push(event); },
    subscribe: (listener) => { listeners.push(listener); return () => undefined; },
    listPets: () => live,
    pets: { removeInstance, get: async (petId: string) => live.find(pet => pet.petId === petId) } as unknown as StudioPluginContext['pets'],
    listDispatchQueues: () => [],
    petSessions: {
      snapshot: async () => { throw new Error('not used'); },
      observe: async () => { throw new Error('not used'); },
    },
    hooks: {
      expose: () => () => undefined,
      contribute: ((_plugin: string, _hook: string, contribution: (hook: StudioHttpRoutesHook) => () => void) => contribution({
        invalidate: () => assert.fail('Unexpected UI invalidation'),
        register: (route) => { routes.set(`${route.method} ${route.path}`, route); return () => undefined; },
      })) as StudioPluginContext['hooks']['contribute'],
    },
    storage: { dialect: 'sqlite', open: (migrations) => storage.open('channel', migrations) },
    clients: { get: async (clientId: string) => ({ clientId, label: clientId }) } as unknown as StudioPluginContext['clients'],
    models: { resolve: () => { throw new Error('not used'); } },
  };
  await plugin.start!(context);
  t.after(() => plugin.stop?.());

  const owner = { kind: 'human' as const, id: 'local' };
  const { channel: { channelId } } = await plugin.service.createChannel(owner, { title: 'Release', pets: [] });
  const other = (await plugin.service.createChannel(owner, { title: 'Other', pets: [] })).channel.channelId;
  live.push({ petId: 'writer', name: 'Writer', definitionId: 'writer', channelId, createdAt: new Date().toISOString() },
    { petId: 'writer-other', name: 'Writer', definitionId: 'writer', channelId: other, createdAt: new Date().toISOString() });
  const protectedChannel = (await plugin.service.createChannel(owner, { title: 'Protected', prompt: 'Original', pets: [] }, { studio: true })).channel.channelId;
  await plugin.service.addMember(owner, protectedChannel, { kind: 'human', id: 'guest' });
  const update = (clientId: string, scope: 'studio' | 'client', patch: Record<string, unknown>) => routes.get('POST /channels/update')!.handle({
    url: new URL('http://studio/channels/update'), headers: {}, readText: async () => '',
    readJson: async () => ({ channelId: protectedChannel, ...patch }), principal: { clientId, scope },
  });
  assert.equal((await update('guest', 'client', { prompt: 'Forged' })).status, 403);
  assert.equal((await update('local', 'client', { prompt: 'Forged by creator' })).status, 403);
  assert.equal((await update('guest', 'client', { title: 'Allowed' })).status ?? 200, 200);
  assert.equal((await update('admin', 'client', { prompt: 'Forged' })).status, 403);
  assert.equal((await update('admin', 'studio', { prompt: 'Recovered' })).status ?? 200, 200);
  assert.equal((await plugin.service.readContext(owner, protectedChannel)).channel.prompt, 'Recovered');
  let at = 0;
  const lifecycle = async (state: string, invocationId: string, petId = 'writer', scope: unknown = { namespace: 'channel', id: channelId }) => {
    const event: StudioEvent = {
      eventId: `${invocationId}:${state}`, type: `dispatch.${state}`, source: 'resident-pet',
      occurredAt: new Date(Date.UTC(2026, 9, 28, 0, 0, at++)).toISOString(),
      payload: { invocationId, petId, request: 'r', scope },
    };
    for (const listener of listeners) await listener(event);
  };
  const working = async (id = channelId) => {
    const result = await routes.get('GET /channels/context')!.handle({
      url: new URL(`http://studio/channels/context?channelId=${id}`), headers: {},
      readText: async () => '', readJson: async () => null, principal: { clientId: 'local', scope: 'studio' },
    });
    assert.equal(result.kind, 'json');
    return (result.body as { working: ChannelWorking[] }).working;
  };
  const changes = () => notified.filter(event => event.type === 'channel.working').map(event => event.payload);

  await lifecycle('queued', 'a');
  assert.deepEqual(await working(), []);
  await lifecycle('running', 'a');
  // A run elsewhere, or one without a Channel scope, says nothing about this Channel.
  await lifecycle('running', 'b', 'writer-other', { namespace: 'channel', id: other });
  await lifecycle('running', 'c', 'writer', null);
  assert.deepEqual(await working(), [{ participantId: 'pet:writer', since: '2026-10-28T00:00:01.000Z' }]);
  assert.deepEqual(await working(other), [{ participantId: 'pet:writer-other', since: '2026-10-28T00:00:02.000Z' }]);
  // A reply mid-run does not end the run; a review wait does, and resuming works again.
  await lifecycle('message', 'a');
  assert.equal((await working()).length, 1);
  await lifecycle('waiting', 'a');
  assert.deepEqual(await working(), []);
  await lifecycle('running', 'a');
  await lifecycle('completed', 'a');
  assert.deepEqual(await working(), []);
  // A Pet that is not a member is not shown even while it runs in the Channel's scope.
  await lifecycle('running', 'd', 'reviewer');
  assert.deepEqual(await working(), []);

  assert.deepEqual(changes(), [
    { channelId, participantId: 'pet:writer', working: true },
    { channelId: other, participantId: 'pet:writer-other', working: true },
    { channelId, participantId: 'pet:writer', working: false },
    { channelId, participantId: 'pet:writer', working: true },
    { channelId, participantId: 'pet:writer', working: false },
    { channelId, participantId: 'pet:reviewer', working: true },
  ]);

  const binding = await plugin.service.reserveSession(channelId, 'writer', () => 'writer-session');
  await plugin.service.confirmSession(binding);
  const deliverables = [{ uri: 'artifact://workspace/session/report/report.pdf', title: 'Report' }];
  const reply = async (messageId: string, refs: unknown) => {
    for (const listener of listeners) await listener({
      eventId: messageId, type: 'dispatch.message', source: 'resident-pet', occurredAt: '2026-11-05T00:00:00Z',
      payload: { petId: 'writer', invocationId: messageId, sessionId: binding.sessionId, scope: { namespace: 'channel', id: channelId },
        message: { type: 'message.completed', messageId, text: 'Ready.', deliverables: refs } },
    });
  };
  await reply('valid-reply', deliverables);
  const saved = (await plugin.service.readContext(owner, channelId)).messages;
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0]!.deliverables, deliverables);
  await reply('invalid-reply', [{ uri: 4 }]);
  assert.equal((await plugin.service.readContext(owner, channelId)).messages.length, 1);
  assert.ok(notified.some(event => event.type === 'channel.message_failed'
    && (event.payload as { externalRef: string }).externalRef === 'invalid-reply'));
});

test('an accepted Pet output survives a terminal event during a registry lookup', async (t) => {
  const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
  t.after(() => storage.close());
  const notified: Array<{ type: string; payload?: unknown }> = [];
  const listeners: Array<(event: StudioEvent) => unknown> = [];
  const live: ReturnType<StudioPluginContext['listPets']> = [];
  let releaseLookup!: () => void;
  let lookupStarted!: () => void;
  const gate = new Promise<void>(resolve => { releaseLookup = resolve; });
  const started = new Promise<void>(resolve => { lookupStarted = resolve; });
  let delayLookup = false;
  let closed = false;
  let ownerOverride: string | undefined;
  const plugin = createChannelPlugin({ httpRoute: false });
  const context = {
    dispatch: async () => { throw new Error('not used'); },
    registerContextProvider: () => () => undefined,
    allocateSessionId: () => 'writer-session',
    notify: (event: { type: string; payload?: unknown }) => { notified.push(event); },
    subscribe: (listener: (event: StudioEvent) => unknown) => { listeners.push(listener); return () => undefined; },
    listPets: () => closed ? [] : live,
    pets: {
      removeInstance: async () => undefined,
      get: async (petId: string) => {
        if (delayLookup) { delayLookup = false; lookupStarted(); await gate; }
        const pet = live.find(item => item.petId === petId);
        return pet && (closed ? { ...pet, channelId: ownerOverride ?? pet.channelId, closedAt: '2026-11-05T00:00:00Z' } : pet);
      },
    },
    clients: { get: async (clientId: string) => ({ clientId, label: clientId }) },
    storage: { dialect: 'sqlite', open: (migrations: Parameters<typeof storage.open>[1]) => storage.open('channel', migrations) },
    hooks: { expose: () => () => undefined },
  } as unknown as StudioPluginContext;
  await plugin.start!(context);
  t.after(() => plugin.stop?.());
  const owner = { kind: 'human' as const, id: 'owner' };
  const channelId = (await plugin.service.createChannel(owner, { title: 'Race', pets: [] })).channel.channelId;
  live.push({ petId: 'writer', name: 'Writer', definitionId: 'writer', channelId, createdAt: new Date().toISOString() });
  const binding = await plugin.service.reserveSession(channelId, 'writer', () => 'writer-session');
  await plugin.service.confirmSession(binding);
  const event = (type: string, invocationId: string, sessionId = binding.sessionId): StudioEvent => ({
    eventId: `${invocationId}:${type}`, type: `dispatch.${type}`, source: 'resident-pet', occurredAt: '2026-11-05T00:00:00Z',
    payload: { invocationId, petId: 'writer', sessionId, scope: { namespace: 'channel', id: channelId },
      ...(type === 'message' ? { message: { type: 'message.completed', messageId: invocationId, text: 'Finished.' } } : {}) },
  });
  const emit = async (value: StudioEvent) => { for (const listener of listeners) await listener(value); };
  await emit(event('running', 'accepted'));
  delayLookup = true;
  const output = emit(event('message', 'accepted'));
  await started;
  closed = true;
  await emit(event('completed', 'accepted'));
  releaseLookup();
  await output;
  assert.deepEqual((await plugin.service.readContext(owner, channelId)).messages.map(message => message.externalRef), ['accepted']);

  // A stale invocation, mismatched binding, or changed owner cannot gain authority.
  await emit(event('message', 'not-accepted'));
  await emit(event('running', 'wrong-session'));
  await emit(event('message', 'wrong-session', 'different-session'));
  ownerOverride = 'other-channel';
  await emit(event('running', 'wrong-owner'));
  await emit(event('message', 'wrong-owner'));
  assert.deepEqual((await plugin.service.readContext(owner, channelId)).messages.map(message => message.externalRef), ['accepted']);
  const failures = notified.filter(item => item.type === 'channel.message_failed').map(item => (item.payload as { externalRef: string }).externalRef);
  assert.deepEqual(failures, ['not-accepted', 'wrong-session', 'wrong-owner']);
});

test('Head can select a stop target without an @mention or reply while multiple Pets are working', async t => {
  const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
  t.after(() => storage.close());
  const plugin = createChannelPlugin({ httpRoute: false });
  const dispatched: Parameters<StudioPluginContext['dispatch']>[0][] = [];
  const pets: ReturnType<StudioPluginContext['listPets']> = [];
  const queues: ReturnType<StudioPluginContext['listDispatchQueues']> = [];
  let revoked = false;
  await plugin.start!({
    dispatch: async (request: Parameters<StudioPluginContext['dispatch']>[0]) => {
      dispatched.push(request);
      return { petId: request.petId, invocationId: 'next' };
    },
    listPets: () => pets, listDispatchQueues: () => queues,
    clients: { get: async (clientId: string) => ({ clientId, label: clientId, ...(revoked ? { revokedAt: 'now' } : {}) }) },
    storage: { dialect: 'sqlite', open: (migrations: Parameters<typeof storage.open>[1]) => storage.open('channel', migrations) },
    notify: () => {}, subscribe: () => () => {}, hooks: { expose: () => () => {} },
    registerContextProvider: () => () => {},
  } as unknown as StudioPluginContext);
  t.after(() => plugin.stop?.());
  const human = { kind: 'human' as const, id: 'owner' };
  const { channel } = await plugin.service.createChannel(human, { title: 'Assignees', pets: [] });
  const channelId = channel.channelId;
  const scope = { namespace: 'channel', id: channelId };
  const at = new Date().toISOString();
  const targets: Array<{ sessionId: string; dispatchId: string; sourceMessageId: string }> = [];
  for (const id of ['red', 'blue']) {
    pets.push({ petId: id, name: id, definitionId: id, channelId, createdAt: at });
    const binding = await plugin.service.reserveSession(channelId, id, () => id + '-session');
    await plugin.service.confirmSession(binding);
    const original = (await plugin.sendMessage(channelId, { body: 'Synthetic work for ' + id }, human)).message;
    const target = { sessionId: binding.sessionId, dispatchId: id + '-run', sourceMessageId: original.messageId };
    targets.push(target);
    queues.push({
      petId: id, state: 'busy', activeOperation: 'dispatch', queuedConversations: 0, queuedDispatches: 0,
      activeDispatch: { ...target, enqueuedAt: at, scope, origin: { namespace: 'channel', id: original.messageId } },
    });
  }
  const signal = new AbortController().signal;
  const implicit = (await plugin.sendMessage(channelId, { body: 'Red, the one you are working on can stop.' }, human)).message;
  assert.deepEqual(implicit.mentions, []);
  assert.equal(implicit.replyTo, undefined);
  await assert.rejects(plugin.head.stop(channelId, 'red', implicit.messageId,
    { ...targets[0]!, dispatchId: 'stale-run' }, signal), /no longer active/);
  assert.equal(dispatched.length, 0);
  await plugin.head.stop(channelId, 'red', implicit.messageId, targets[0]!, signal);
  await assert.rejects(plugin.head.stop(channelId, 'blue', implicit.messageId, targets[1]!, signal), /already handled/);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0]!.petId, 'red');
  dispatched.length = 0;
  const selected = (await plugin.sendMessage(channelId, {
    body: 'Stop the current work. Check this attachment.', replyTo: targets[0]!.sourceMessageId,
    deliverables: [{ uri: 'artifact://workspace/report.txt', title: 'Report' }],
  }, human)).message;
  revoked = true;
  await assert.rejects(plugin.head.dispatch(channelId, 'red', selected.messageId, signal, targets[0]!.sessionId, true), /no longer active/);
  await assert.rejects(plugin.head.stop(channelId, 'red', selected.messageId, targets[0]!, signal), /no longer active/);
  revoked = false;
  assert.equal(dispatched.length, 0);
  await plugin.head.stop(channelId, 'red', selected.messageId, targets[0]!, signal);
  await assert.rejects(plugin.head.stop(channelId, 'red', selected.messageId, targets[0]!, signal), /already handled/);
  const request = dispatched[0]!;
  assert.ok(request.kind === 'stop');
  assert.equal(dispatched.length, 1);
  assert.deepEqual(request.target, { sessionId: targets[0]!.sessionId, dispatchId: targets[0]!.dispatchId, scope });
  assert.deepEqual(Object.keys(request).sort(), ['kind', 'petId', 'signal', 'target']);
  const submit = (text: string) => plugin.head.dispatch(channelId, 'red', selected.messageId, signal,
    targets[0]!.sessionId, true, text);
  await assert.rejects(submit('Invented request'), ChannelAccessError);
  await assert.rejects(submit(selected.body), ChannelAccessError);
  await submit('Check this attachment.');
  assert.equal(dispatched.length, 2);
  const work = dispatched[1]!;
  assert.equal(work.kind, undefined);
  assert.equal(work.delivery, 'priority');
  assert.equal(work.origin?.id, selected.messageId);
  assert.deepEqual(work.attachments, selected.deliverables);
  const envelope = JSON.parse(work.request.split('\n').slice(1, -1).join('\n'));
  assert.equal(envelope.message.body, 'Check this attachment.');
  assert.equal(envelope.excerpt, true);
  assert.deepEqual(await plugin.service.getMessage(channelId, selected.messageId), selected);
  assert.equal(envelope.message.messageId, selected.messageId);
  assert.equal(envelope.referencedMessage.messageId, targets[0]!.sourceMessageId);

  const mixed = (await plugin.sendMessage(channelId, {
    body: '导出退款表。旧的核对停掉。退款表只含四月，不含五月。', replyTo: selected.messageId,
    deliverables: [{ uri: 'artifact://workspace/april.csv' }],
  }, human)).message;
  const forward = (text: string) => plugin.head.dispatch(channelId, 'red', mixed.messageId, signal,
    targets[0]!.sessionId, false, text);
  for (const invalid of ['导出退款表。\n含六月。', '只含四月\n导出退款表。', '导出退款表。\n导出退款表。',
    '导出退款表。\n旧的核对停掉。\n退款表只含四月，不含五月。']) {
    await assert.rejects(forward(invalid), ChannelAccessError);
  }
  const body = '导出退款表。\n退款表只含四月，不含五月。';
  await forward(body);
  assert.equal(dispatched.length, 3);
  const forwarded = dispatched[2]!;
  assert.equal(forwarded.kind, undefined);
  assert.deepEqual(JSON.parse(forwarded.request.split('\n').slice(1, -1).join('\n')), {
    type: 'channel_message', version: 1, excerpt: true, message: { ...mixed, body }, referencedMessage: selected,
  });
  assert.deepEqual(forwarded.attachments, [...mixed.deliverables!, ...selected.deliverables!]);
  assert.deepEqual(await plugin.service.getMessage(channelId, mixed.messageId), mixed);
});
