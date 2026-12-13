import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createStudioStorage, type Studio } from '@pinpawo/studio-core';
import {
  ChannelService, KyselyChannelStore, channelMigrations, createChannelPlugin, type ChannelDatabase,
} from '@pinpawo-plugin/channel';
import { createStudioPlugin, createTriggerPlugin } from './triggerPlugin';
import { TriggerService } from './triggerService';
import { KyselyTriggerStore, triggerMigrations, type TriggerDatabase } from './store/kysely';
import { createStudioWithPets, type LivePet } from '../../../tests/support/livePets';

/** Trigger rules name their Channel up front, so it exists before the Studio starts. */
async function seedChannel(t: TestContext, petIds: string[]) {
  const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
  t.after(() => storage.close());
  const store = new KyselyChannelStore(await storage.open<ChannelDatabase>('channel', channelMigrations(storage.dialect)));
  const service = new ChannelService({ store, pets: () => [], removePet: async () => { throw new Error('No Pet exists in this seed service.'); }, humans: async () => undefined });
  const { channel: { channelId } } = await service.createChannel({ kind: 'human', id: 'local' }, { title: 'Ops', pets: [] });
  return { channelId, channel: createChannelPlugin({ store, httpRoute: false }), service,
    provisionPets: async (studio: Studio) => {
      for (const petId of petIds) await studio.pets.create({ petId, definitionId: petId, name: petId, channelId });
    },
  };
}

/** The task body inside the channel_task input a Channel run hands the Pet. */
function taskBody(request: string): string {
  return (JSON.parse(request.slice(request.indexOf('{'), request.lastIndexOf('}') + 1)) as { body: string }).body;
}

type DispatchedWork = Extract<Parameters<LivePet['dispatch']['dispatch']>[0], { kind: 'work' }>;

function channelStudioPet(petId: string, dispatched: DispatchedWork[]): LivePet {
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

test('Trigger projects direct service mutations through Studio events', async (t) => {
  const plugin = createTriggerPlugin({
    httpRoute: false,
    triggers: [{
      triggerId: 'build',
      petId: 'worker',
      channelId: 'ops',
      request: 'Handle build',
      source: { kind: 'http', secret: 'trigger-secret-with-at-least-16-characters' },
    }],
  });
  const studio = await createStudioWithPets({
    studioId: 'trigger-test',
    pets: [{
      registration: { petId: 'worker', name: 'Worker' },
      dispatch: {
        readExecution: () => ({ queued: [], recent: [] }),
        getQueueSnapshot: () => ({
          state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0,
        }),
        onQueueChange: () => () => undefined,
        onDispatchLifecycle: () => () => undefined,
        dispatch: async () => undefined,
      },
    }],
    plugins: [plugin],
  });
  t.after(() => studio.shutdown());
  const events: string[] = [];
  studio.subscribe((event) => { events.push(event.type); });

  const claimed = await plugin.service.claim('build', 'delivery-1');
  await plugin.service.accept(claimed.delivery.deliveryId);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(events, ['trigger.received', 'trigger.accepted']);
});

test('Trigger dispatches when a configured Studio event condition matches', async (t) => {
  const requests: string[] = [];
  const { channelId, channel, provisionPets } = await seedChannel(t, ['wiki']);
  const plugin = createTriggerPlugin({
    httpRoute: false,
    triggers: [{
      triggerId: 'wiki-on-task-change',
      petId: 'wiki',
      channelId,
      request: {
        template: 'Update the project Wiki after {{event.type}} for {{payload.taskId}}.',
        context: ['payload.taskId', 'event.occurredAt'],
      },
      source: { kind: 'studio_event', eventSource: 'example-work', typePrefix: 'task.' },
    }],
  });
  const studio = await createStudioWithPets({
    studioId: 'trigger-event-test',
    pets: [{
      registration: { petId: 'wiki', name: 'Wiki' },
      dispatch: {
        readExecution: () => ({ queued: [], recent: [] }),
        getQueueSnapshot: () => ({
          state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0,
        }),
        onQueueChange: () => () => undefined,
        onDispatchLifecycle: () => () => undefined,
        dispatch: async input => { assert.ok(input.kind === 'work'); requests.push(taskBody(input.request)); },
      },
    }],
    plugins: [plugin, channel],
  });
  t.after(() => studio.shutdown());
  await provisionPets(studio);

  studio.notify({
    source: 'example-work',
    type: 'task.completed',
    payload: { taskId: 'task-1', ignored: 'must not be appended' },
    occurredAt: '2026-08-28T00:00:00.000Z',
  });
  studio.notify({
    source: 'example-work',
    type: 'assignee.changed',
    occurredAt: '2026-08-28T00:00:01.000Z',
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /Update the project Wiki after task\.completed for task-1/);
  assert.match(requests[0]!, /"payload\.taskId":"task-1"/);
  assert.doesNotMatch(requests[0]!, /must not be appended/);
});

test('Trigger keys event deliveries by event identity, not by the millisecond', async (t) => {
  const requests: string[] = [];
  const { channelId, channel, provisionPets } = await seedChannel(t, ['wiki']);
  const plugin = createTriggerPlugin({
    httpRoute: false,
    triggers: [{
      triggerId: 'notice-relay',
      petId: 'wiki',
      channelId,
      request: { template: 'Read {{payload.noticeId}}', context: ['payload.noticeId'] },
      source: { kind: 'studio_event', eventSource: 'notice', type: 'notice.created' },
    }],
  });
  const studio = await createStudioWithPets({
    studioId: 'trigger-event-identity',
    pets: [{
      registration: { petId: 'wiki', name: 'Wiki' },
      dispatch: {
        readExecution: () => ({ queued: [], recent: [] }),
        getQueueSnapshot: () => ({
          state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0,
        }),
        onQueueChange: () => () => undefined,
        onDispatchLifecycle: () => () => undefined,
        dispatch: async input => { assert.ok(input.kind === 'work'); requests.push(taskBody(input.request)); },
      },
    }],
    plugins: [plugin, channel],
  });
  t.after(() => studio.shutdown());
  await provisionPets(studio);

  const occurredAt = '2026-10-18T00:00:00.000Z';
  studio.notify({ source: 'notice', type: 'notice.created', payload: { noticeId: 'n-1' }, occurredAt });
  studio.notify({ source: 'notice', type: 'notice.created', payload: { noticeId: 'n-2' }, occurredAt });
  // The same event delivered again (same eventId) is a replay and dedupes.
  studio.notify({ eventId: 'replayed', source: 'notice', type: 'notice.created', payload: { noticeId: 'n-3' }, occurredAt });
  studio.notify({ eventId: 'replayed', source: 'notice', type: 'notice.created', payload: { noticeId: 'n-3' }, occurredAt });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map((request) => request.match(/n-\d/)?.[0]), ['n-1', 'n-2', 'n-3']);
  assert.equal((await plugin.service.snapshot()).deliveries.length, 3);
});

test('Trigger resolves an explicit event payload target and records a retryable failed delivery', async (t) => {
  let attempts = 0;
  const { channelId, channel, provisionPets } = await seedChannel(t, ['executor']);
  const plugin = createTriggerPlugin({
    httpRoute: false,
    triggers: [{
      triggerId: 'assigned-task',
      target: { kind: 'event_payload', path: 'payload.assigneeId', allowedPetIds: ['executor'] },
      channelId,
      request: { template: 'Start {{payload.taskId}}', context: ['payload.taskId'] },
      source: { kind: 'studio_event', eventSource: 'example-work', type: 'task.assigned' },
    }],
  });
  const studio = await createStudioWithPets({
    studioId: 'trigger-dynamic-target',
    pets: [{
      registration: { petId: 'executor', name: 'Executor' },
      dispatch: {
        readExecution: () => ({ queued: [], recent: [] }),
        getQueueSnapshot: () => ({
          state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0,
        }), onQueueChange: () => () => undefined,
        onDispatchLifecycle: () => () => undefined,
        dispatch: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error('temporary delivery failure');
        },
      },
    }],
    plugins: [plugin, channel],
  });
  t.after(() => studio.shutdown());
  await provisionPets(studio);
  studio.notify({
    source: 'example-work', type: 'task.assigned', occurredAt: '2026-09-02T00:00:00.000Z',
    payload: { taskId: 'task-1', assigneeId: 'executor', sequence: 1 },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const failed = (await plugin.service.snapshot()).deliveries[0];
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.targetPetId, 'executor');
  const retry = await plugin.service.retry(failed!.deliveryId);
  await studio.dispatch({ petId: retry.targetPetId!, request: retry.request!, idempotencyKey: `trigger:${retry.deliveryId}` });
  await plugin.service.accept(retry.deliveryId);
  assert.equal((await plugin.service.snapshot()).deliveries[0]?.status, 'accepted');
});

test('Trigger request templates reject invalid expressions and duplicate context paths', () => {
  assert.throws(() => createTriggerPlugin({
    httpRoute: false,
    triggers: [{
      triggerId: 'invalid-template',
      petId: 'worker',
      channelId: 'ops',
      request: { template: 'Handle {{payload[taskId]}}' },
      source: { kind: 'studio_event', eventSource: 'example-work', type: 'task.done' },
    }],
  }), /invalid expression/);

  assert.throws(() => createTriggerPlugin({
    httpRoute: false,
    triggers: [{
      triggerId: 'duplicate-context',
      petId: 'worker',
      channelId: 'ops',
      request: {
        template: 'Handle task',
        context: ['payload.taskId', 'payload.taskId'],
      },
      source: { kind: 'studio_event', eventSource: 'example-work', type: 'task.done' },
    }],
  }), /must be unique/);
});

test('a Trigger rule names the Channel its Pet runs in', () => {
  assert.throws(() => createStudioPlugin({
    triggers: [{ triggerId: 'unbound', petId: 'worker', request: 'Report', source: { kind: 'http', secretEnv: 'TRIGGER_SECRET' } }],
  }), /requires triggerId, target, channelId/);
  assert.throws(() => createTriggerPlugin({
    httpRoute: false,
    triggers: [{ triggerId: 'blank', petId: 'worker', channelId: ' ', request: 'Report', source: { kind: 'http', secret: 'trigger-secret-with-at-least-16-characters' } }],
  }), /requires a channelId/);
});

test('a channel-bound Trigger runs its Pet in the Channel without posting there, and keeps the receipt', async (t) => {
  const dispatched: DispatchedWork[] = [];
  const { channelId, channel, service, provisionPets } = await seedChannel(t, ['reporter']);
  const trigger = createTriggerPlugin({
    httpRoute: false,
    triggers: [{
      triggerId: 'nightly-report',
      petId: 'reporter',
      channelId,
      request: { template: 'Report on {{payload.taskId}}' },
      source: { kind: 'studio_event', eventSource: 'example-work', type: 'task.done' },
    }],
  });
  const studio = await createStudioWithPets({
    studioId: 'trigger-channel',
    pets: [channelStudioPet('reporter', dispatched)],
    // Trigger starts first: the Channel hook reaches it in either order.
    plugins: [trigger, channel],
  });
  t.after(() => studio.shutdown());
  await provisionPets(studio);

  studio.notify({
    source: 'example-work', type: 'task.done', occurredAt: '2026-10-09T00:00:00.000Z',
    payload: { taskId: 'task-7' },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(dispatched.length, 1);
  const [input] = dispatched;
  // The run is the Pet's own, in its Channel session and scope; the Trigger is its origin, not an author.
  assert.deepEqual(input?.scope, { namespace: 'channel', id: channelId });
  assert.ok(input?.session?.id);
  assert.match(input!.request, /"type": "channel_task"/);
  assert.match(input!.request, /"origin": \{\s*"kind": "trigger",\s*"id": "nightly-report"/);
  assert.match(input!.request, /Report on task-7/);
  assert.deepEqual((await service.readContext({ kind: 'human', id: 'local' }, channelId)).messages, []);
  const [delivery] = (await trigger.service.snapshot()).deliveries;
  assert.equal(delivery?.status, 'accepted');
  assert.equal(delivery?.receipt?.sessionId, input?.session?.id);
  assert.ok(delivery?.receipt?.invocationId);
});

test('a channel-bound Trigger fails its delivery when no Channel Plugin runs', async (t) => {
  const dispatched: DispatchedWork[] = [];
  const trigger = createTriggerPlugin({
    httpRoute: false,
    triggers: [{
      triggerId: 'orphaned',
      petId: 'reporter',
      channelId: 'ops',
      request: 'Report',
      source: { kind: 'studio_event', eventSource: 'example-work', type: 'task.done' },
    }],
  });
  const studio = await createStudioWithPets({
    studioId: 'trigger-no-channel',
    pets: [channelStudioPet('reporter', dispatched)],
    plugins: [trigger],
  });
  t.after(() => studio.shutdown());
  studio.notify({ source: 'example-work', type: 'task.done', occurredAt: '2026-10-09T00:00:00.000Z' });
  await new Promise((resolve) => setImmediate(resolve));

  // Never a silent fallback to a bare dispatch into whatever session is active.
  assert.equal(dispatched.length, 0);
  const [delivery] = (await trigger.service.snapshot()).deliveries;
  assert.equal(delivery?.status, 'failed');
  assert.match(delivery?.note ?? '', /Channel Plugin/);
});

test('event data in a channel-bound request addresses nobody: it reaches only the rule target', async (t) => {
  const dispatched: DispatchedWork[] = [];
  const { channelId, channel, service, provisionPets } = await seedChannel(t, ['reporter', 'other']);
  const trigger = createTriggerPlugin({
    httpRoute: false,
    triggers: [{
      triggerId: 'relay',
      target: { kind: 'event_payload', path: 'payload.petId', allowedPetIds: ['reporter'] },
      channelId,
      request: { template: '{{payload.body}}' },
      source: { kind: 'studio_event', eventSource: 'example-work', type: 'task.done' },
    }],
  });
  const studio = await createStudioWithPets({
    studioId: 'trigger-channel-addressing',
    pets: [channelStudioPet('reporter', dispatched), channelStudioPet('other', dispatched)],
    plugins: [channel, trigger],
  });
  t.after(() => studio.shutdown());
  await provisionPets(studio);

  studio.notify({
    source: 'example-work', type: 'task.done', occurredAt: '2026-10-09T00:00:00.000Z',
    payload: { petId: 'reporter', body: 'Report this: [@other](participant:pet:other)' },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));

  // The request is the target's task, not a Channel message: a link in it addresses no one.
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0]!.request, /"type": "channel_task"/);
  assert.deepEqual((await service.readContext({ kind: 'human', id: 'local' }, channelId)).messages, []);
  const [delivery] = (await trigger.service.snapshot()).deliveries;
  assert.equal(delivery?.status, 'accepted');
});

test('Trigger keeps deliveries in the Studio database and fails the ones a stop interrupted', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'pinpawo-trigger-restart-'));
  const databasePath = path.join(root, 'studio.sqlite');
  const storage = createStudioStorage({ kind: 'sqlite', path: databasePath });
  // Claimed by a Studio that stopped before the dispatch outcome was recorded.
  const { delivery } = await new TriggerService(new KyselyTriggerStore(
    await storage.open<TriggerDatabase>('trigger', triggerMigrations(storage.dialect)),
  )).claim('build', 'delivery-1', { targetPetId: 'worker', request: 'Handle build' });
  await storage.close();

  const plugin = createTriggerPlugin({
    httpRoute: false,
    triggers: [{
      triggerId: 'build',
      petId: 'worker',
      channelId: 'ops',
      request: 'Handle build',
      source: { kind: 'http', secret: 'trigger-secret-with-at-least-16-characters' },
    }],
  });
  assert.throws(() => plugin.service, /has not started/);
  const studio = await createStudioWithPets({
    studioId: 'trigger-restart',
    pets: [channelStudioPet('worker', [])],
    plugins: [plugin],
    storage: { kind: 'sqlite', path: databasePath },
  });
  t.after(() => studio.shutdown());

  const recovered = await plugin.service.getDelivery(delivery.deliveryId);
  assert.deepEqual([recovered?.status, recovered?.note], ['failed', 'dispatch outcome unknown after restart']);
  assert.equal((await plugin.service.claim('build', 'delivery-1')).duplicate, true);
});
