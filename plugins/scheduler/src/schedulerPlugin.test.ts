import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createStudioStorage, StudioClients, type StudioPlugin } from '@pinpawo/studio-core';
import type { StudioHttpRoute, StudioHttpRoutesHook } from '@pinpawo-plugin/studio-http';
import {
  createChannelPlugin, type ChannelInputsHook,
} from '@pinpawo-plugin/channel';
import { sql } from 'kysely';
import { createSchedulerPlugin } from './schedulerPlugin';
import { SchedulerService } from './schedulerService';
import { KyselyScheduleStore, schedulerMigrations, type SchedulerDatabase } from './store/kysely';
import { createChannelWithPets, createStudioWithPets, type LivePet } from '../../../tests/support/livePets';

type DispatchedWork = Extract<Parameters<LivePet['dispatch']['dispatch']>[0], { kind: 'work' }>;

function recordingPet(petId: string, dispatched: DispatchedWork[]): LivePet {
  return {
    registration: { petId, name: petId },
    dispatch: {
      readExecution: () => ({ queued: [], recent: [] }),
      getQueueSnapshot: () => ({
        state: 'open' as const, activeOperation: null, queuedConversations: 0, queuedDispatches: 0,
      }),
      onQueueChange: () => () => undefined,
      onDispatchLifecycle: () => () => undefined,
      dispatch: async input => { assert.ok(input.kind === 'work'); dispatched.push(input); },
    },
  };
}

test('Studio routes validate live ownership and input, support keyed creation, edit and cancel', async (t) => {
  const routes = new Map<string, StudioHttpRoute>();
  const scheduler = createSchedulerPlugin();
  const studio = await createStudioWithPets({
    studioId: 'scheduler-routes',
    pets: [recordingPet('worker', []), recordingPet('reviewer', [])],
    plugins: [scheduler, {
      name: 'http', toolkits: [],
      start({ hooks }) {
        hooks.expose<StudioHttpRoutesHook>('routes', {
          register(route) {
            const key = `${route.method} ${route.path}`;
            routes.set(key, route);
            return () => routes.delete(key);
          },
          invalidate() {},
        });
      },
    }],
  });
  t.after(() => studio.shutdown());
  async function call(path: string, input?: unknown) {
    const url = new URL(path, 'http://fixture.invalid');
    const route = routes.get(`${input ? 'POST' : 'GET'} ${url.pathname}`)!;
    assert.equal(route.authorization ?? 'studio', 'studio');
    return route.handle({ url, headers: {}, readText: async () => JSON.stringify(input), readJson: async () => input });
  }
  const input = {
    channelId: 'fixture', petId: 'worker', request: 'report', runAt: '2099-05-01T09:00Z', creationKey: randomUUID(),
  };
  for (const invalid of [
    { channelId: 'elsewhere' }, { petId: 'missing' }, { creationKey: null }, { creationKey: 'bad' },
    { request: ' ' }, { request: 'x'.repeat(100_001) }, { runAt: '2099-02-29T10:00Z' },
    { runAt: '2099-02-28T10:00' }, { runAt: '42' },
  ]) {
    assert.equal((await call('/scheduler', { ...input, ...invalid })).status, 400);
  }
  const created = await call('/scheduler', input);
  assert.equal(created.status, 201);
  assert.deepEqual(await call('/scheduler', input), created);
  assert.equal((await call('/scheduler', { ...input, request: 'different' })).status, 409);
  const [first] = (await scheduler.service.snapshot()).schedules;
  assert.deepEqual((await call('/scheduler')).body, { schedules: [first], lastEventSequence: 1, supportsEditing: true });
  const control = '/scheduler/control';
  const edit = {
    action: 'edit', scheduleId: first.scheduleId, expectedUpdatedAt: first.updatedAt, channelId: first.channelId,
    petId: 'reviewer', request: 'check', runAt: '2099-05-02T09:00Z',
  };
  for (const invalid of [{ channelId: 'elsewhere' }, { petId: 'missing' }, { expectedUpdatedAt: undefined }, { runAt: 'now' }]) {
    assert.equal((await call(control, { ...edit, ...invalid })).status, 400);
  }
  const response = await call(control, edit);
  const edited = await scheduler.service.get(first.scheduleId);
  assert.equal(edited?.petId, 'reviewer');
  assert.deepEqual(response.body, { schedule: edited });
  assert.equal((await call(control, edit)).status, 409);
  await studio.pets.closeInstance('reviewer', { confirmStop: true });
  assert.equal((await call(control, { ...edit, expectedUpdatedAt: edited?.updatedAt })).status, 400);
  const cancel = { action: 'cancel', scheduleId: first.scheduleId };
  for (const expectedUpdatedAt of [null, '', 123, 'invalid', '2099-02-29T00:00:00.000Z']) {
    assert.equal((await call(control, { ...cancel, expectedUpdatedAt })).status, 400);
  }
  assert.equal((await call(control, { ...cancel, expectedUpdatedAt: first.updatedAt })).status, 409);
  assert.deepEqual(await scheduler.service.get(first.scheduleId), edited);
  const cancelled = await call(control, cancel);
  assert.equal((await scheduler.service.get(first.scheduleId))?.status, 'cancelled');
  assert.deepEqual(cancelled.body, { schedule: await scheduler.service.get(first.scheduleId) });
  assert.equal((await call(control, cancel)).status, 400);
  assert.equal((await call(control, { ...cancel, scheduleId: 'missing' })).status, 400);
  const events = await scheduler.service.events(1);
  assert.deepEqual(events.map(event => event.eventType), ['edited', 'cancelled']);
  assert.deepEqual((await call('/scheduler/events?after=1&limit=200')).body, { events });
});

const fakeChannelOptions = { pluginName: 'test-channel' };
function fakeChannel(run: ChannelInputsHook['run']): StudioPlugin {
  return {
    name: fakeChannelOptions.pluginName, toolkits: [],
    start({ hooks }) { hooks.expose<ChannelInputsHook>('inputs', { run }); },
  };
}

for (const retainReceipt of [true, false]) {
  test(`receipt write failure records uncertainty and never replays (receipt writable: ${retainReceipt})`, async (t) => {
    const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
    const db = await storage.open<SchedulerDatabase>('scheduler', schedulerMigrations(storage.dialect));
    const condition = retainReceipt ? sql`new.status = 'dispatched'` : sql`new.invocation_id is not null`;
    await sql`create trigger fail_receipt before update on schedules when ${condition}
      begin select raise(abort, 'simulated receipt write failure'); end`.execute(db);
    const scheduler = createSchedulerPlugin({ store: new KyselyScheduleStore(db), httpRoute: false, channel: fakeChannelOptions });
    const receipt = { invocationId: 'inv', sessionId: 'session' };
    let admissions = 0;
    const studio = await createStudioWithPets({
      studioId: 'receipt-error', pets: [recordingPet('worker', [])],
      plugins: [scheduler, fakeChannel(async () => { admissions++; return receipt; })],
    });
    t.after(async () => { await studio.shutdown(); await storage.close(); });
    const events: string[] = [];
    const recovered = new Promise<void>(resolve => {
      studio.subscribe(event => {
        events.push(event.type);
        if (event.type === 'schedule.recovered') resolve();
      });
    });
    const schedule = await scheduler.service.create({ petId: 'worker', channelId: 'fixture', request: 'report', runAt: new Date().toISOString() });
    await recovered;
    const stored = await scheduler.service.get(schedule.scheduleId);
    assert.equal(stored?.status, 'failed');
    assert.equal(stored?.outcomeUnknown, true);
    assert.match(stored?.note ?? '', /outcome unknown/i);
    assert.deepEqual(stored?.receipt, retainReceipt ? receipt : undefined);
    assert.equal(events.includes('schedule.failed'), false);
    assert.equal(await scheduler.service.claimDue(), null);
    assert.equal(admissions, 1);
  });
}

test('only explicit refusals emit schedule.failed when the Channel hook throws', async (t) => {
  const scheduler = createSchedulerPlugin({ httpRoute: false, channel: fakeChannelOptions });
  const studio = await createStudioWithPets({
    studioId: 'scheduler-refusal', pets: [recordingPet('worker', [])],
    plugins: [scheduler, fakeChannel(async (_channel, _pet, request) => {
      if (request === 'refused') throw Object.assign(new Error('busy'), { name: 'PetDispatchRefusedError' });
      throw new Error('session confirmation failed');
    })],
  });
  t.after(() => studio.shutdown());
  for (const request of ['refused', 'uncertain']) {
    const terminal = new Promise<string>(resolve => {
      const unsubscribe = scheduler.service.subscribe(({ event }) => {
        if (event.status !== 'failed') return;
        unsubscribe();
        resolve(event.eventType);
      });
    });
    const { scheduleId } = await scheduler.service.create({ petId: 'worker', channelId: 'fixture', request, runAt: new Date().toISOString() });
    assert.equal(await terminal, request === 'refused' ? 'failed' : 'recovered');
    assert.equal((await scheduler.service.get(scheduleId))?.outcomeUnknown, request !== 'refused');
  }
});

test('lost Channel session confirmation after admission records an unknown outcome without replay', async (t) => {
  const dispatched: DispatchedWork[] = [];
  const channel = createChannelPlugin({ httpRoute: false });
  const scheduler = createSchedulerPlugin({ httpRoute: false });
  const studio = await createStudioWithPets({
    studioId: 'scheduler-lost-confirmation', pets: [recordingPet('worker', dispatched)], plugins: [scheduler, channel],
  });
  t.after(() => studio.shutdown());
  const { channel: { channelId } } = await createChannelWithPets(studio, channel.service,
    { kind: 'human', id: 'local' }, { title: 'Ops', pets: ['worker'] });
  t.mock.method(channel.service, 'confirmSession', async () => { throw new Error('Lost confirmation'); }, { times: 1 });

  const events: string[] = [];
  const terminal = new Promise<void>(resolve => {
    studio.subscribe(({ type }) => {
      if (type === 'dispatch.accepted' || type.startsWith('schedule.')) events.push(type);
      if (['schedule.failed', 'schedule.fired', 'schedule.recovered'].includes(type)) resolve();
    });
  });
  const { scheduleId } = await scheduler.service.create({
    petId: 'worker', channelId, request: 'report', runAt: new Date().toISOString(),
  });
  await terminal;
  assert.deepEqual(events, ['schedule.created', 'schedule.claimed', 'dispatch.accepted', 'schedule.recovered']);
  const stored = await scheduler.service.get(scheduleId);
  assert.equal(stored?.outcomeUnknown, true);
  assert.equal(stored?.receipt, undefined);
  assert.equal(await scheduler.service.claimDue(), null);
  assert.equal(dispatched.length, 1);
});

for (const channelFirst of [true, false]) {
  test(`shutdown drains just the current admission (channel first: ${channelFirst})`, async (t) => {
    const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
    t.after(() => storage.close());
    const store = new KyselyScheduleStore(await storage.open<SchedulerDatabase>('scheduler', schedulerMigrations(storage.dialect)));
    const offline = new SchedulerService(store);
    for (const request of ['one', 'two', 'three']) {
      await offline.create({ petId: 'worker', channelId: 'fixture', request, runAt: new Date().toISOString() });
    }
    let started!: () => void;
    let release!: () => void;
    const admitted = new Promise<void>(resolve => { started = resolve; });
    const waiting = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const channel = fakeChannel(async () => {
      calls++;
      started();
      await waiting;
      return { invocationId: 'inv', sessionId: 'session' };
    });
    const scheduler = createSchedulerPlugin({ store, httpRoute: false, channel: fakeChannelOptions });
    const studio = await createStudioWithPets({
      studioId: 'scheduler-stop', pets: [recordingPet('worker', [])], plugins: channelFirst ? [channel, scheduler] : [scheduler, channel],
    });
    await admitted;
    const stopping = studio.shutdown();
    await new Promise(resolve => setImmediate(resolve));
    release();
    await stopping;
    assert.equal(calls, 1);
    assert.deepEqual((await offline.snapshot()).schedules.map(row => row.status), ['dispatched', 'scheduled', 'scheduled']);
  });
}

test('Scheduler runs one due schedule exactly once', async (t) => {
  const dispatched: DispatchedWork[] = [];
  const events: string[] = [];
  const channel = createChannelPlugin({ httpRoute: false });
  const plugin = createSchedulerPlugin({ pollIntervalMs: 10, httpRoute: false });
  const studio = await createStudioWithPets({
    studioId: 'scheduler-test',
    pets: [recordingPet('worker', dispatched)],
    plugins: [plugin, channel],
  });
  t.after(() => studio.shutdown());
  const { channel: { channelId } } = await createChannelWithPets(studio!, channel.service, { kind: 'human', id: 'local' }, { title: 'Ops', pets: ['worker'] });
  studio.subscribe((event) => { if (event.source !== 'channel') events.push(event.type); });

  const schedule = await plugin.service.create({
    petId: 'worker',
    channelId,
    request: 'run once',
    runAt: new Date(Date.now() - 1000).toISOString(),
  });
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(dispatched.length, 1);
  assert.equal((await plugin.service.get(schedule.scheduleId))?.status, 'dispatched');
  assert.deepEqual(events, [
    'schedule.created',
    'schedule.claimed',
    'dispatch.accepted',
    'schedule.fired',
  ]);
});

test('Scheduler audits configured dispatch queues without changing their admission state', async (t) => {
  const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
  t.after(() => storage.close());
  const events: Array<{ type: string; payload?: unknown }> = [];
  const plugin = createSchedulerPlugin({
    pollIntervalMs: 10,
    dispatchQueueAudit: { intervalMs: 1_000 },
    httpRoute: false,
  });
  await plugin.start({
    dispatch: async () => ({ petId: 'worker', invocationId: 'unused' }),
    registerContextProvider: () => () => undefined,
    allocateSessionId: () => 'unused',
    notify: (event) => { events.push(event); },
    subscribe: () => () => undefined,
    listPets: () => [{ petId: 'worker', name: 'Worker', definitionId: 'worker', channelId: 'channel-one', createdAt: 't' }],
    pets: {} as Parameters<typeof plugin.start>[0]['pets'],
    listDispatchQueues: () => [{
      petId: 'worker', state: 'blocked', activeOperation: null, queuedConversations: 0, queuedDispatches: 2,
    }],
    petSessions: {
      snapshot: async () => { throw new Error('not used'); },
      observe: async () => { throw new Error('not used'); },
    },
    hooks: {
      expose: () => () => undefined,
      contribute: () => () => undefined,
    },
    storage: { dialect: 'sqlite', open: (migrations) => storage.open('scheduler', migrations) },
    clients: new StudioClients(async () => { throw new Error('not used'); }),
    models: { resolve: () => { throw new Error('not used'); } },
  });
  t.after(() => plugin.stop?.());

  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, 'dispatch.queues_attention_required');
  const payload = events[0]?.payload as {
    queues?: unknown;
    attentionStates?: unknown;
    checkedAt?: string;
  } | undefined;
  assert.deepEqual(payload?.queues, [{
    petId: 'worker', state: 'blocked', activeOperation: null, queuedConversations: 0, queuedDispatches: 2,
  }]);
  assert.deepEqual(payload?.attentionStates, ['waiting', 'blocked']);
  const checkedAt = payload?.checkedAt;
  assert.ok(typeof checkedAt === 'string' && Number.isFinite(Date.parse(checkedAt)));
});

test('a channel-bound schedule runs its Pet in the Channel without posting there, and keeps the receipt', async (t) => {
  const dispatched: DispatchedWork[] = [];
  const channel = createChannelPlugin({ httpRoute: false });
  const scheduler = createSchedulerPlugin({ pollIntervalMs: 10, httpRoute: false });
  const studio = await createStudioWithPets({
    studioId: 'scheduler-channel',
    pets: [recordingPet('reporter', dispatched)],
    plugins: [scheduler, channel],
  });
  t.after(() => studio.shutdown());
  const { channel: { channelId } } = await createChannelWithPets(studio!, channel.service, { kind: 'human', id: 'local' }, { title: 'Ops', pets: ['reporter'] });

  const schedule = await scheduler.service.create({
    petId: 'reporter', channelId, request: 'Write the nightly report',
    runAt: new Date(Date.now() - 1000).toISOString(),
  });
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(dispatched.length, 1);
  assert.deepEqual(dispatched[0]?.scope, { namespace: 'channel', id: channelId });
  assert.ok(dispatched[0]?.session?.id);
  assert.match(dispatched[0]!.request, /"type": "channel_task"/);
  assert.match(dispatched[0]!.request, new RegExp(`"origin": \\{\\s*"kind": "scheduler",\\s*"id": "${schedule.scheduleId}"`));
  assert.deepEqual((await channel.service.readContext({ kind: 'human', id: 'local' }, channelId)).messages, []);
  const stored = await scheduler.service.get(schedule.scheduleId);
  assert.equal(stored?.status, 'dispatched');
  assert.equal(stored?.receipt?.sessionId, dispatched[0]?.session?.id);
  assert.ok(stored?.receipt?.invocationId);
});

test('a channel-bound schedule fails when its Pet is not a member of the Channel', async (t) => {
  const dispatched: DispatchedWork[] = [];
  const channel = createChannelPlugin({ httpRoute: false });
  const scheduler = createSchedulerPlugin({ pollIntervalMs: 10, httpRoute: false });
  const studio = await createStudioWithPets({
    studioId: 'scheduler-channel-member',
    pets: [recordingPet('reporter', dispatched)],
    plugins: [scheduler, channel],
  });
  t.after(() => studio.shutdown());
  const { channel: { channelId } } = await createChannelWithPets(studio!, channel.service, { kind: 'human', id: 'local' }, { title: 'Ops', pets: [] });

  const schedule = await scheduler.service.create({
    petId: 'reporter', channelId, request: 'Write the nightly report',
    runAt: new Date(Date.now() - 1000).toISOString(),
  });
  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(dispatched.length, 0);
  const stored = await scheduler.service.get(schedule.scheduleId);
  assert.equal(stored?.status, 'failed');
  assert.equal(stored.outcomeUnknown, false);
  assert.match(stored?.note ?? '', /not a member/);
});

test('a channel-bound schedule fails when no Channel Plugin runs', async (t) => {
  const dispatched: DispatchedWork[] = [];
  const scheduler = createSchedulerPlugin({ pollIntervalMs: 10, httpRoute: false });
  const studio = await createStudioWithPets({
    studioId: 'scheduler-no-channel',
    pets: [recordingPet('reporter', dispatched)],
    plugins: [scheduler],
  });
  t.after(() => studio.shutdown());

  const schedule = await scheduler.service.create({
    petId: 'reporter', channelId: 'ops', request: 'Write the nightly report',
    runAt: new Date(Date.now() - 1000).toISOString(),
  });
  await new Promise((resolve) => setTimeout(resolve, 60));

  // Never a silent fallback to a bare dispatch into whatever session is active.
  assert.equal(dispatched.length, 0);
  const stored = await scheduler.service.get(schedule.scheduleId);
  assert.equal(stored?.status, 'failed');
  assert.equal(stored.outcomeUnknown, false);
  assert.match(stored?.note ?? '', /Channel Plugin/);
});

for (const order of ['scheduler first', 'channel first'] as const) {
  test(`a channel-bound schedule that fell due while stopped is delivered on restart (${order})`, async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), 'pinpawo-scheduler-restart-'));
    const databasePath = path.join(root, 'studio.sqlite');
    const originalChannel = createChannelPlugin({ httpRoute: false });
    const originalStudio = await createStudioWithPets({
      studioId: 'scheduler-restart', pets: [recordingPet('reporter', [])], plugins: [originalChannel],
      storage: { kind: 'sqlite', path: databasePath },
    });
    const { channel: { channelId } } = await createChannelWithPets(originalStudio, originalChannel.service,
      { kind: 'human', id: 'local' }, { title: 'Ops', pets: ['reporter'] });
    await originalStudio.shutdown();
    const storage = createStudioStorage({ kind: 'sqlite', path: databasePath });
    // Stored before the restart and already due when the Studio comes back.
    const offline = new SchedulerService(new KyselyScheduleStore(
      await storage.open<SchedulerDatabase>('scheduler', schedulerMigrations(storage.dialect)),
    ));
    const schedule = await offline.create({
      petId: 'reporter', channelId, request: 'Write the nightly report',
      runAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await storage.close();
    const channel = createChannelPlugin({ httpRoute: false });

    const dispatched: DispatchedWork[] = [];
    const scheduler = createSchedulerPlugin({ pollIntervalMs: 10, httpRoute: false });
    const studio = await createStudioWithPets({
      studioId: 'scheduler-restart',
      pets: [recordingPet('reporter', dispatched)],
      plugins: order === 'scheduler first' ? [scheduler, channel] : [channel, scheduler],
      storage: { kind: 'sqlite', path: databasePath },
    });
    t.after(() => studio.shutdown());
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.equal(dispatched.length, 1);
    assert.deepEqual(dispatched[0]?.scope, { namespace: 'channel', id: channelId });
    assert.equal((await scheduler.service.get(schedule.scheduleId))?.status, 'dispatched');
  });
}
