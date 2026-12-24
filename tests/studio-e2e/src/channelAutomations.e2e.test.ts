import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createChannelPlugin } from '@pinpawo-plugin/channel';
import { createSchedulerPlugin, type Schedule } from '@pinpawo-plugin/scheduler';
import { createStudioHttpPlugin } from '@pinpawo-plugin/studio-http';
import { createTriggerPlugin, type TriggerDelivery } from '@pinpawo-plugin/trigger';
import { readChannelTestTask, type ChannelTestTask } from '../../support/channelDispatchInput';
import { createChannelWithPets, createStudioWithPets, type LivePet } from '../../support/livePets';

async function fixture(t: TestContext) {
  const calls: ChannelTestTask[] = [];
  const worker = (petId: string): LivePet => ({
    registration: { petId, name: 'Reviewer' }, // Identical labels in different Channels.
    dispatch: {
      readExecution: () => ({ queued: [], recent: [] }),
      getQueueSnapshot: () => ({ state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0 }),
      onQueueChange: () => () => {}, onDispatchLifecycle: () => () => {},
      dispatch: async command => {
        assert.ok(command.kind === 'work');
        calls.push(readChannelTestTask(command.request));
      },
    },
  });
  const token = randomUUID().toString();
  const channel = createChannelPlugin();
  const scheduler = createSchedulerPlugin({ pollIntervalMs: 20 });
  const trigger = createTriggerPlugin({ triggers: [] });
  const http = createStudioHttpPlugin({ port: 0, authToken: token });
  const studio = await createStudioWithPets({
    studioId: 'channel-automations', pets: [worker('alpha'), worker('beta')],
    plugins: [channel, scheduler, trigger, http],
  });
  t.after(() => studio.shutdown());
  const me = { kind: 'human', id: 'local' } as const;
  const create = async (petId: string) => (await createChannelWithPets(studio, channel.service, me,
    { title: petId, pets: [petId] })).channel.channelId;
  const channelId = await create('alpha');
  const other = await create('beta');
  const base = 'http://127.0.0.1:' + http.address()!.port;
  const api = (path: string, body?: unknown, key = token) => fetch(base + path, {
    headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
  });
  const request = async <T>(path: string, body?: unknown): Promise<T> => {
    const response = await api(path, body);
    const data = await response.json();
    assert.ok(response.ok, path + ' failed: ' + JSON.stringify(data));
    return data as T;
  };
  const target = { channelId, petId: 'alpha', request: 'Review the release notes' };
  return { target, other, api, request, channel, calls, scheduler, trigger };
}

async function until(check: () => Promise<boolean>) {
  for (let index = 0; index < 200; index++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for a local Studio event.');
}

test('Channel management HTTP denies anonymous and client writes, including both delivery controls', async t => {
  const { request, api, target, calls } = await fixture(t);
  const { key } = await request<{ key: string }>('/clients', { clientId: 'guest', label: 'Guest' });
  for (const [path, body] of [
    ['/scheduler', { ...target, runAt: new Date().toISOString() }],
    ['/scheduler/control', { action: 'edit', scheduleId: 'missing' }],
    ['/triggers/rules', { ...target, enabled: true, source: 'schedule.fired', triggerId: 'rule' }],
    ['/triggers/control', { action: 'retry', deliveryId: 'missing' }],
    ['/triggers/control', { action: 'redeliver', deliveryId: 'missing' }],
  ] as const) {
    assert.equal((await api(path, body, '')).status, 401, path);
    assert.equal((await api(path, body, key)).status, 403, path);
  }
  assert.equal(calls.length, 0);
});

test('Concurrent creates coalesce, stale edits cannot win, and a cancelled plan cannot be edited', async t => {
  const { api, request, target, calls } = await fixture(t);
  const input = { ...target, runAt: new Date(Date.now() + 86_400_000).toISOString(), creationKey: randomUUID() };
  const create = () => request<{ schedule: Schedule }>('/scheduler', input);
  const [first, second] = await Promise.all([create(), create()]);
  const { scheduleId, updatedAt } = first.schedule;
  assert.equal(second.schedule.scheduleId, scheduleId);
  const snapshot = await request<{ supportsEditing: boolean; schedules: Schedule[] }>('/scheduler');
  assert.equal(snapshot.supportsEditing, true);
  assert.equal(snapshot.schedules.length, 1);
  assert.ok(!(await api('/scheduler', { ...input, petId: 'beta', creationKey: randomUUID() })).ok);
  const edit = { ...target, action: 'edit', scheduleId, expectedUpdatedAt: updatedAt,
    request: 'Review the final draft', runAt: input.runAt };
  const { schedule } = await request<{ schedule: Schedule }>('/scheduler/control', edit);
  assert.equal(schedule.request, edit.request);
  assert.notEqual(schedule.updatedAt, updatedAt);
  assert.equal((await api('/scheduler/control', edit)).status, 409);
  const cancel = { action: 'cancel', scheduleId, expectedUpdatedAt: schedule.updatedAt };
  assert.equal((await api('/scheduler/control', { ...cancel, expectedUpdatedAt: updatedAt })).status, 409);
  const { schedule: cancelled } = await request<{ schedule: Schedule }>('/scheduler/control', cancel);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal((await api('/scheduler/control', cancel)).status, 409);
  assert.equal((await api('/scheduler/control', { ...edit, expectedUpdatedAt: schedule.updatedAt })).status, 409);
  const history = await request<{ events: { eventType: string }[] }>('/scheduler/events?after=0&limit=200');
  assert.deepEqual(history.events.map(event => event.eventType), ['created', 'edited', 'cancelled']);
  assert.equal(calls.length, 0);
});

test('Preview is inert, human events are channel-local, and replay is a separate admission', async t => {
  const { api, request, target, other, channel, calls, trigger } = await fixture(t);
  const rule = { ...target, triggerId: 'human-message', source: 'channel.message.created', enabled: true };
  const { preview } = await request<{ preview: typeof rule }>('/triggers/rules', { ...rule, preview: true });
  assert.deepEqual(preview, rule);
  const initial = await request<{ supportsRuleEditing: boolean; triggers: unknown[] }>('/triggers');
  assert.equal(initial.supportsRuleEditing, true);
  assert.deepEqual(initial.triggers, []);
  assert.ok(!(await api('/triggers/rules', { ...rule, petId: 'beta' })).ok);
  const saved = await request<{ trigger: { revision: number } }>('/triggers/rules', rule);
  assert.equal((await api('/triggers/rules', rule)).status, 409);
  const message = (channelId: string) => request('/channels/messages', { channelId, body: 'Update' });
  await message(other);
  await channel.service.postMessage({ kind: 'pet', id: 'alpha' }, target.channelId, { body: 'Reply' });
  await message(target.channelId);
  await until(async () => (await trigger.service.snapshot()).deliveries.some(d => d.status === 'accepted'));
  const delivery = (await trigger.service.snapshot()).deliveries[0]!;
  assert.equal(delivery.channelId, target.channelId);
  assert.ok(delivery.receipt?.invocationId && delivery.receipt.sessionId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.body, rule.request);
  assert.equal(calls[0]!.channelId, target.channelId);
  const control = { deliveryId: delivery.deliveryId };
  assert.equal((await api('/triggers/control', { ...control, action: 'retry' })).status, 409);
  await request('/triggers/control', { ...control, action: 'redeliver' });
  await until(async () => calls.length === 2);
  const { deliveries } = await request<{ deliveries: TriggerDelivery[] }>('/triggers');
  assert.equal(deliveries.length, 2);
  assert.equal(new Set(deliveries.map(row => row.deliveryId)).size, 2);
  assert.ok(deliveries.every(row => row.status === 'accepted'));
  const pause = { ...rule, expectedRevision: saved.trigger.revision, enabled: false };
  await request('/triggers/rules', pause);
  assert.equal((await api('/triggers/rules', pause)).status, 409);
});

test('A fired schedule can wake a local rule, with separate invocation receipts and no manufactured channel reply', async t => {
  const { request, target, scheduler, trigger, calls } = await fixture(t);
  await request('/triggers/rules', { ...target, triggerId: 'after-admission', source: 'schedule.fired',
    request: 'Observe the new request', enabled: true });
  await request('/scheduler', { ...target, runAt: new Date(Date.now() + 100).toISOString(), creationKey: randomUUID() });
  await until(async () => (await trigger.service.snapshot()).deliveries.some(d => d.status === 'accepted'));
  const plan = (await scheduler.service.snapshot()).schedules[0]!;
  const delivery = (await trigger.service.snapshot()).deliveries[0]!;
  assert.equal(plan.status, 'dispatched');
  assert.ok(plan.receipt?.invocationId && delivery.receipt?.invocationId);
  assert.notEqual(plan.receipt.invocationId, delivery.receipt.invocationId);
  assert.deepEqual(calls.map(call => call.origin.kind), ['scheduler', 'trigger']);
  const context = await request<{ messages: unknown[] }>('/channels/context?channelId=' + target.channelId);
  assert.deepEqual(context.messages, []);
});

test('A lost session confirmation after admission must not fire a schedule failure rule', async t => {
  const { request, target, scheduler, channel, calls } = await fixture(t);
  await request('/triggers/rules', { ...target, triggerId: 'on-rejection', source: 'schedule.failed',
    request: 'Handle an actual rejection', enabled: true });
  t.mock.method(channel.service, 'confirmSession', async () => { throw new Error('Lost confirmation'); }, { times: 1 });
  await request('/scheduler', { ...target, runAt: new Date().toISOString(), creationKey: randomUUID() });
  await until(async () => (await scheduler.service.snapshot()).schedules[0]?.status === 'failed');
  const plan = (await scheduler.service.snapshot()).schedules[0]!;
  assert.equal(plan.outcomeUnknown, true);
  assert.deepEqual((await scheduler.service.events()).map(event => event.eventType), ['created', 'claimed', 'recovered']);
  assert.deepEqual(calls.map(call => call.origin.kind), ['scheduler']);
});
