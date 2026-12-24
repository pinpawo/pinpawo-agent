import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createStudioStorage, type StudioEventHandler, type StudioPluginContext } from '@pinpawo/studio-core';
import type { ChannelInputsHook } from '@pinpawo-plugin/channel';
import type { StudioHttpRoute, StudioHttpRoutesHook } from '@pinpawo-plugin/studio-http';
import { createTriggerPlugin, type TriggerDefinition } from './triggerPlugin';

const rule = {
  triggerId: 'ops_1-review', channelId: 'ops', petId: 'worker', source: 'channel.message.created',
  request: 'Review {{payload.body}}', enabled: true,
};
const message = { channelId: 'ops', author: { kind: 'human' }, body: 'event text', sequence: 1 };

/** Drive the registered hooks synchronously with fake Studio events, no HTTP listener or resident runtime. */
async function fixture(t: TestContext, triggers: TriggerDefinition[] = []) {
  const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
  const routes = new Map<string, StudioHttpRoute>();
  const http: StudioHttpRoutesHook = {
    register: route => {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
    invalidate: () => {},
  };
  const calls: Parameters<ChannelInputsHook['run']>[] = [];
  const errors: Error[] = [];
  const inputs: ChannelInputsHook = {
    run: async (...args) => {
      calls.push(args);
      const error = errors.shift();
      if (error) throw error;
      return { invocationId: `invocation-${calls.length}`, sessionId: 'session' };
    },
  };
  const pets = [['worker', 'ops'], ['second', 'ops'], ['other', 'dev']].map(([petId, channelId]) => ({
    petId, channelId, name: 'Same name', definitionId: 'worker', createdAt: '2026-01-01T00:00:00Z',
  }));
  let listener: StudioEventHandler | undefined;
  const context: Pick<StudioPluginContext, 'storage' | 'hooks' | 'listPets' | 'subscribe' | 'notify'> = {
    storage: { dialect: storage.dialect, open: migrations => storage.open('trigger', migrations) },
    hooks: {
      expose: () => assert.fail(),
      contribute: <T>(plugin: string, name: string, install: (hook: T) => void | (() => void)) => {
        const hook = plugin === 'channel' && name === 'inputs' ? inputs : plugin === 'http' && name === 'routes' ? http : assert.fail();
        return install(hook as T) ?? (() => {});
      },
    },
    listPets: () => pets,
    subscribe: handler => {
      listener = handler;
      return () => { listener = undefined; };
    },
    notify: () => {},
  };
  let plugin = createTriggerPlugin({ triggers });
  t.after(async () => { await plugin.stop?.(); await storage.close(); });
  await plugin.start(context as StudioPluginContext);
  let next = 0;
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const route = routes.get('/triggers' + path);
    assert.ok(route);
    assert.equal(route.method, body === undefined ? 'GET' : 'POST');
    const result = await route.handle({
      url: new URL(route.path, 'http://fixture.invalid'), headers,
      readJson: async () => body, readText: async () => JSON.stringify(body),
    });
    assert.equal(result.kind, 'json');
    return { status: result.status ?? 200, body: result.body };
  };
  return {
    routes, calls, errors, pets, call,
    get service() { return plugin.service; },
    async restart(config: TriggerDefinition[] = triggers) {
      await plugin.stop?.();
      assert.equal(routes.size, 0);
      plugin = createTriggerPlugin({ triggers: config });
      await plugin.start(context as StudioPluginContext);
    },
    async emit(payload: unknown, type = rule.source, source = 'channel') {
      assert.ok(listener);
      await listener({ source, type, payload, eventId: String(++next), occurredAt: '2026-01-01T00:00:00Z' });
    },
  };
}

test('Studio preview is validation-only and accepts exactly the managed rule contract', async t => {
  const { call, routes, calls, emit } = await fixture(t);
  for (const path of ['', '/events', '/rules', '/control']) {
    const route = routes.get('/triggers' + path);
    assert.ok(route);
    assert.equal(route.authorization ?? 'studio', 'studio');
  }
  for (const path of ['/invoke', '/github']) assert.equal(routes.get('/triggers' + path)?.authorization, 'route');
  for (const invalid of [
    { triggerId: '' }, { triggerId: 'a'.repeat(65) }, { triggerId: 'a.b' }, { triggerId: '试' },
    { petId: 'unknown' }, { petId: 'other' }, { channelId: 'dev' }, { channelId: '' },
    { source: 'schedule.created' }, { source: '__proto__' }, { source: { kind: 'http' } },
    { secretEnv: 'FORBIDDEN' }, { target: { kind: 'event_payload' } }, { request: { template: 'text' } },
    { request: ' ' }, { request: 'x'.repeat(100_001) }, { request: 'a\0b' }, { request: '\uD800' },
    { enabled: 1 }, { preview: 'yes' },
    { expectedRevision: 0 }, { expectedRevision: 1.5 }, { expectedRevision: '1' },
  ]) {
    assert.equal((await call('/rules', { ...rule, ...invalid })).status, 400);
  }
  assert.deepEqual(await call('/rules', { ...rule, request: '  ' + rule.request + '\n', preview: true }),
    { status: 200, body: { preview: rule } });
  await emit(message);
  assert.equal(calls.length, 0);
  assert.deepEqual((await call('')).body, { supportsRuleEditing: true, triggers: [], deliveries: [], lastEventSequence: 0 });
  assert.equal((await call('/rules', { ...rule, expectedRevision: 1 })).status, 409);
});

test('managed rules persist, match only their own human messages, and dispatch the literal preview once', async t => {
  const f = await fixture(t);
  const trigger = {
    triggerId: rule.triggerId, managed: true, enabled: true, revision: 1, channelId: 'ops',
    source: { kind: 'studio_event', eventSource: 'channel', type: rule.source },
    target: { kind: 'pet', petId: 'worker' }, request: { template: rule.request },
  };
  assert.deepEqual(await f.call('/rules', { ...rule, request: '  ' + rule.request + '  ' }), { status: 201, body: { trigger } });
  assert.equal((await f.call('/rules', rule)).status, 409);
  assert.equal((await f.call('/rules', { ...rule, preview: true })).status, 409);
  await f.restart();
  assert.deepEqual((await f.call('')).body, { supportsRuleEditing: true, triggers: [trigger], deliveries: [], lastEventSequence: 0 });
  await f.emit({ ...message, channelId: 'dev' });
  await f.emit({ author: message.author });
  await f.emit({ channelId: 'ops' });
  await f.emit({ ...message, author: { kind: 'pet' } });
  await f.emit(message, rule.source, 'scheduler');
  await f.emit(message, 'channel.message.updated');
  assert.deepEqual(f.calls, []);
  await f.emit(message);
  await f.emit(message);
  const [delivery] = (await f.service.snapshot()).deliveries;
  assert.equal(delivery?.status, 'accepted');
  assert.equal(delivery?.channelId, 'ops');
  assert.deepEqual(delivery?.receipt, { invocationId: 'invocation-1', sessionId: 'session' });
  assert.deepEqual(f.calls, [['ops', 'worker', rule.request, { kind: 'trigger', id: rule.triggerId },
    { idempotencyKey: 'trigger:' + delivery!.deliveryId }]]);
  const pause = { ...rule, enabled: false, expectedRevision: 1 };
  assert.equal((await f.call('/rules', { ...pause, preview: true })).status, 200);
  assert.deepEqual(await f.call('/rules', pause), { status: 200, body: { trigger: { ...trigger, enabled: false, revision: 2 } } });
  assert.equal((await f.call('/rules', { ...rule, expectedRevision: 1 })).status, 409);
  assert.equal((await f.call('/rules', { ...rule, expectedRevision: 1, preview: true })).status, 409);
  await f.restart();
  await f.emit({ ...message, sequence: 2 });
  assert.equal((await f.call('/control', { action: 'redeliver', deliveryId: delivery!.deliveryId })).status, 409);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.call('/rules', { ...rule, expectedRevision: 2 })).status, 200);
  await f.emit({ ...message, sequence: 3 });
  assert.equal(f.calls.length, 2);
});

test('scheduler sources require a matching producer and channel and isolate an invalid configured template', async t => {
  const f = await fixture(t, [{
    triggerId: 'configured', petId: 'worker', channelId: 'ops', request: { template: '{{payload.missing}}' },
    source: { kind: 'studio_event', eventSource: 'scheduler', type: 'schedule.fired' },
  }]);
  for (const source of ['schedule.fired', 'schedule.failed']) {
    const input = { ...rule, source, triggerId: source.slice(9), request: source };
    assert.equal((await f.call('/rules', input)).status, 201);
    const before = f.calls.length;
    await f.emit({ channelId: 'dev' }, source, 'scheduler');
    await f.emit({}, source, 'scheduler');
    await f.emit({ channelId: 'ops' }, source, 'channel');
    if (source === 'schedule.failed') {
      await f.emit({ channelId: 'ops', outcomeUnknown: true }, source, 'scheduler');
      await f.emit({ channelId: 'ops', note: 'dispatch outcome unknown after restart' }, source, 'scheduler');
    }
    assert.equal(f.calls.length, before);
    await f.emit({ channelId: 'ops', petId: 'second', sequence: 42 }, source, 'scheduler');
  }
  assert.deepEqual(f.calls.map(args => args.slice(0, 3)), [['ops', 'worker', 'schedule.fired'], ['ops', 'worker', 'schedule.failed']]);
});

test('configuration shadows a colliding stored rule without exposing credentials or replacing either rule', async t => {
  const f = await fixture(t);
  await f.call('/rules', rule);
  const configured = { triggerId: rule.triggerId, channelId: 'ops', petId: 'second', request: 'configured' };
  await f.restart([{ ...configured, source: { kind: 'http', secret: 'synthetic-test-secret' } }]);
  assert.deepEqual((await f.call('')).body, {
    supportsRuleEditing: true, deliveries: [], lastEventSequence: 0,
    triggers: [{ triggerId: rule.triggerId, channelId: 'ops', request: 'configured', target: { kind: 'pet', petId: 'second' }, source: { kind: 'http' } }],
  });
  assert.equal((await f.call('/rules', rule)).status, 409);
  assert.equal((await f.call('/rules', { ...rule, expectedRevision: 1 })).status, 409);
  assert.equal((await f.call('/invoke', { triggerId: rule.triggerId, idempotencyKey: 'test', payload: {} })).status, 401);
  await f.emit(message);
  assert.equal(f.calls.length, 0);
  await f.restart();
  await f.emit(message);
  assert.equal(f.calls.length, 1);
});

test('a replacement webhook cannot fetch an earlier Studio rule input through its delivery key', async t => {
  const f = await fixture(t);
  await f.call('/rules', rule);
  await f.emit(message);
  const [original] = (await f.service.snapshot()).deliveries;
  await f.restart([{
    triggerId: rule.triggerId, channelId: 'ops', petId: 'second', request: 'external',
    source: { kind: 'http', secret: 'synthetic-test-secret' },
  }]);
  const invoke = (idempotencyKey: string) => f.call('/invoke',
    { triggerId: rule.triggerId, idempotencyKey, payload: {} }, { authorization: 'Trigger synthetic-test-secret' });
  const conflict = await invoke(original.idempotencyKey);
  assert.equal(conflict.status, 422);
  assert.deepEqual(Object.keys(conflict.body as object), ['error']);
  assert.equal((await invoke('external-key')).status, 202);
  assert.equal((await invoke('external-key')).status, 200);
  assert.equal(f.calls.length, 2);
});

test('only a confirmed refusal can retry, reusing the original input even after a request edit', async t => {
  const f = await fixture(t);
  await f.call('/rules', rule);
  f.errors.push(Object.assign(new Error('busy'), { name: 'PetDispatchRefusedError' }));
  await f.emit(message);
  const [failed] = (await f.service.snapshot()).deliveries;
  assert.equal(failed.status, 'failed');
  assert.ok(!failed.outcomeUnknown);
  const retry = { action: 'retry', deliveryId: failed.deliveryId };
  const redeliver = { ...retry, action: 'redeliver' };
  assert.equal((await f.call('/control', redeliver)).status, 409);
  assert.equal((await f.call('/control', { ...retry, petId: 'second' })).status, 409);
  await f.call('/rules', { ...rule, request: 'new instruction', expectedRevision: 1 });
  assert.equal((await f.call('/control', retry)).status, 202);
  assert.equal((await f.call('/control', retry)).status, 409);
  assert.deepEqual(f.calls[1], f.calls[0]);
  assert.equal((await f.call('/control', redeliver)).status, 202);
  assert.deepEqual(f.calls[2].slice(0, 4), f.calls[0].slice(0, 4));
  assert.notEqual(f.calls[2][4]?.idempotencyKey, f.calls[0][4]?.idempotencyKey);
  const original = await f.service.getDelivery(failed.deliveryId);
  assert.equal(original?.receipt?.invocationId, 'invocation-2');
  const copy = (await f.service.snapshot()).deliveries.find(d => d.deliveryId !== failed.deliveryId);
  assert.equal(copy?.channelId, 'ops');
  assert.equal(copy?.receipt?.invocationId, 'invocation-3');
  assert.equal(f.calls.length, 3);
});

test('a failed acceptance write preserves the admission receipt and blocks another dispatch', async t => {
  const f = await fixture(t);
  await f.call('/rules', rule);
  t.mock.method(f.service, 'accept', async () => { throw new Error('acceptance write failed'); });
  await f.emit(message);
  await f.restart();

  const [delivery] = (await f.service.snapshot()).deliveries;
  assert.equal(delivery.status, 'failed');
  assert.equal(delivery.outcomeUnknown, true);
  assert.deepEqual(delivery.receipt, { invocationId: 'invocation-1', sessionId: 'session' });
  for (const action of ['retry', 'redeliver']) {
    assert.equal((await f.call('/control', { action, deliveryId: delivery.deliveryId })).status, 409);
  }
  await f.emit(message);
  assert.equal(f.calls.length, 1);
});

test('ambiguous failure on retry survives restart and cannot send again', async t => {
  const f = await fixture(t);
  await f.call('/rules', rule);
  f.errors.push(Object.assign(new Error('busy'), { name: 'PetDispatchRefusedError' }), new Error('confirmation failed'));
  await f.emit(message);
  const [{ deliveryId }] = (await f.service.snapshot()).deliveries;
  const retry = { action: 'retry', deliveryId };
  assert.equal((await f.call('/control', retry)).status, 422);
  await f.restart();
  assert.equal((await f.service.getDelivery(deliveryId))?.outcomeUnknown, true);
  assert.equal((await f.call('/control', retry)).status, 409);
  assert.equal((await f.call('/control', { action: 'redeliver', deliveryId })).status, 409);
  await f.emit(message);
  assert.equal(f.calls.length, 2);
});

test('control rejects changed, missing, and no longer live destinations before creating another attempt', async t => {
  const f = await fixture(t);
  await f.call('/rules', rule);
  await f.emit(message);
  const [{ deliveryId }] = (await f.service.snapshot()).deliveries;
  const redeliver = { action: 'redeliver', deliveryId };
  const { delivery: failed } = await f.service.claim(rule.triggerId, 'failed', {
    channelId: rule.channelId, targetPetId: rule.petId, request: rule.request,
  });
  await f.service.fail(failed.deliveryId, 'refused');
  const retry = { action: 'retry', deliveryId: failed.deliveryId };
  for (const [index, destination] of [{ petId: 'second' }, { channelId: 'dev', petId: 'other' }].entries()) {
    assert.equal((await f.call('/rules', { ...rule, ...destination, expectedRevision: index + 1 })).status, 200);
    assert.equal((await f.call('/control', redeliver)).status, 409);
    assert.equal((await f.call('/control', retry)).status, 409);
  }
  await f.call('/rules', { ...rule, expectedRevision: 3 });
  const { delivery: legacy } = await f.service.claim(rule.triggerId, 'legacy', { targetPetId: rule.petId, request: rule.request });
  await f.service.accept(legacy.deliveryId);
  assert.equal((await f.call('/control', { ...redeliver, deliveryId: legacy.deliveryId })).status, 409);
  f.pets.shift();
  assert.equal((await f.call('/control', redeliver)).status, 409);
  assert.equal((await f.call('/control', retry)).status, 409);
  assert.equal((await f.call('/rules', { ...rule, expectedRevision: 4, preview: true })).status, 400);
  assert.equal((await f.service.snapshot()).deliveries.length, 3);
  assert.equal((await f.service.getDelivery(failed.deliveryId))?.status, 'failed');
  assert.equal(f.calls.length, 1);
});
