import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  KyselyClientStore,
  StudioClients,
  clientMigrations,
  createStudioStorage,
  type ClientDatabase,
  type StudioDispatchReceipt,
  type StudioDispatchRequest,
  type StudioEvent,
  type StudioEventHandler,
  type StudioPetRegistration,
  StudioPetError,
  type StudioPet,
  type StudioPets,
} from '@pinpawo/studio-core';

import {
  createStudioHttpPlugin,
  type StudioHttpPluginContext,
  type StudioHttpRoutesHook,
} from './studioHttpPlugin';

const AUTH_TOKEN = 'test-token-with-at-least-16-characters';

test('Studio artifact route authenticates shared-reference downloads and respects client revocation', async () => {
  const uri = 'artifact://workspace/session/id/report.txt';
  const ref = { uri, name: 'report.txt', mimeType: 'text/plain', size: 6, sha256: 'hash', createdAt: '2026-11-05T00:00:00Z' };
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN, artifactStore: {
    fetch: async value => {
      if (value.endsWith('signed.txt')) return { ref, url: 'https://bucket.example/report?signature=temporary', expiresAt: '2026-11-05T00:15:00Z' };
      return { ref, body: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('report')); controller.close(); } }) };
    },
  } });
  const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
  const harness = createContext();
  harness.context.clients = new StudioClients(async () => new KyselyClientStore(
    await storage.open<ClientDatabase>('studio', clientMigrations),
  ));
  const { key } = await harness.context.clients.create({ clientId: 'reader', label: 'Reader' });
  await plugin.start(harness.context);
  const url = pluginUrl(plugin.address()!.port, `/agent-session/artifacts?uri=${encodeURIComponent(uri)}`);
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };
  try {
    assert.equal((await fetch(url)).status, 401);
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'report');
    const shared = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
    assert.equal(shared.status, 200);
    assert.equal(await shared.text(), 'report');
    assert.equal((await fetch(pluginUrl(plugin.address()!.port, '/pet-sessions/snapshot'), {
      headers: { Authorization: `Bearer ${key}` },
    })).status, 403);
    await harness.context.clients.revoke('reader');
    assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${key}` } })).status, 401);
    const redirect = await fetch(url.replace('report.txt', 'signed.txt'), { headers, redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), 'https://bucket.example/report?signature=temporary');
  } finally { await plugin.stop(); await storage.close(); }
});

test('artifact upload keeps studio authorization, Origin checks, and the separate JSON cap', async (t) => {
  const harness = createContext();
  const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
  harness.context.clients = new StudioClients(async () => new KyselyClientStore(
    await storage.open<ClientDatabase>('studio', clientMigrations),
  ));
  const { key } = await harness.context.clients.create({ clientId: 'reader', label: 'Reader' });
  const puts: Array<{ threadId: string; name: string; mimeType: string; content: string }> = [];
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN,
    maxBodyBytes: 64, maxUploadBytes: 128, allowedOrigins: ['http://localhost:3000'], artifactStore: {
      fetch: async () => { throw new Error('not used'); },
      put: async input => {
        const content = await new Response(input.body).text();
        puts.push({ threadId: input.threadId, name: input.name, mimeType: input.mimeType, content });
        return { uri: 'artifact://workspace/studio-uploads/random/report.txt', name: input.name,
          mimeType: input.mimeType, size: content.length, sha256: '0'.repeat(64), createdAt: '2026-11-07T00:00:00Z' };
      },
    } });
  await plugin.start(harness.context);
  t.after(async () => { await plugin.stop(); await storage.close(); });
  const url = pluginUrl(plugin.address()!.port, '/artifacts/upload?name=report.txt');
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}`, 'Content-Type': 'text/plain' };
  const send = (extra: Record<string, string>) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: 'x' });
  assert.equal((await send({ Authorization: '' })).status, 401);
  assert.equal((await send({ Authorization: `Bearer ${key}` })).status, 403);
  assert.equal((await send({ Origin: 'https://evil.example' })).status, 403);
  assert.equal(puts.length, 0, 'no unauthenticated or client upload reaches storage');
  const payload = 'x'.repeat(128);
  const uploaded = await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'http://localhost:3000' }, body: payload });
  assert.equal(uploaded.status, 201);
  const result = await uploaded.json() as { artifact: { uri: string; size: number } };
  assert.equal(result.artifact.size, payload.length);
  assert.deepEqual(puts, [{ threadId: 'studio-uploads', name: 'report.txt', mimeType: 'text/plain', content: payload }]);
  const tooLarge = await fetch(url, { method: 'POST', headers, body: 'x'.repeat(129) });
  assert.equal(tooLarge.status, 413);
  assert.equal(puts.length, 1, 'oversize Content-Length is refused before storage');
  const wrongMethod = await fetch(url, { headers });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'POST, OPTIONS');
  const json = await fetch(pluginUrl(plugin.address()!.port, '/dispatch'), {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ petId: 'planner', request: 'x'.repeat(65) }),
  });
  assert.equal(json.status, 413);
  const chunkedJson = await fetch(pluginUrl(plugin.address()!.port, '/dispatch'), {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
    body: new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ petId: 'planner', request: 'x'.repeat(65) })));
      controller.close();
    } }), duplex: 'half',
  } as RequestInit);
  assert.equal(chunkedJson.status, 413, 'chunked JSON retains the original body cap');
  assert.deepEqual(harness.requests, []);
});

test('upload receive deadline ends at EOF and does not pretend to cancel a backend commit', async (t) => {
  const harness = createContext();
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN, uploadTimeoutMs: 20, artifactStore: {
    fetch: async () => { throw new Error('not used'); },
    put: async input => {
      const content = await new Response(input.body).text();
      await new Promise(resolve => setTimeout(resolve, 40));
      return { uri: 'artifact://workspace/studio-uploads/random/report.txt', name: input.name,
        mimeType: input.mimeType, size: content.length, sha256: '0'.repeat(64), createdAt: '2026-11-07T00:00:00Z' };
    },
  } });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const response = await fetch(pluginUrl(plugin.address()!.port, '/artifacts/upload?name=report.txt'), {
    method: 'POST', headers: { Authorization: `Bearer ${AUTH_TOKEN}`, 'Content-Type': 'text/plain' }, body: 'file',
  });
  assert.equal(response.status, 201);
});

test('artifact upload needs writable storage and remains a reserved built-in route', async (t) => {
  const harness = createContext();
  let routes: StudioHttpRoutesHook | undefined;
  harness.context.hooks = { expose: (_name, hook) => { routes = hook as StudioHttpRoutesHook; return () => {}; },
    contribute: () => () => {} };
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN, artifactStore: {
    fetch: async () => { throw new Error('not used'); },
  } });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  assert.ok(routes);
  const registeredRoutes = routes;
  assert.throws(() => registeredRoutes.register({ method: 'POST', path: '/artifacts/upload', authorization: 'client',
    handle: () => ({ kind: 'json', body: {} }) }), /reserved/);
  const response = await fetch(pluginUrl(plugin.address()!.port, '/artifacts/upload?name=file.bin'), {
    method: 'POST', headers: { Authorization: `Bearer ${AUTH_TOKEN}`, 'Content-Type': 'application/octet-stream' }, body: 'x',
  });
  assert.equal(response.status, 503);
});

function receipt(request: StudioDispatchRequest): StudioDispatchReceipt {
  return {
    petId: request.petId,
    dispatchId: 'invocation-1',
    ...(request.metadata ? { metadata: request.metadata } : {}),
  };
}

function createContext(options: {
  dispatch?: (request: StudioDispatchRequest) => Promise<StudioDispatchReceipt>;
  pets?: StudioPetRegistration[];
} = {}) {
  const eventHandlers = new Set<StudioEventHandler>();
  const requests: StudioDispatchRequest[] = [];
  const context: StudioHttpPluginContext = {
    dispatch: async (request) => {
      requests.push(request);
      return options.dispatch ? options.dispatch(request) : receipt(request);
    },
    subscribe: (handler) => {
      eventHandlers.add(handler);
      return () => eventHandlers.delete(handler);
    },
    listPets: () => options.pets ?? [],
    hooks: {
      expose: () => () => undefined,
      contribute: () => () => undefined,
    },
  };
  return {
    context,
    requests,
    subscriberCount: () => eventHandlers.size,
    emit: async (event: StudioEvent) => {
      await Promise.all([...eventHandlers].map((handler) => handler(event)));
    },
  };
}

function pluginUrl(port: number, path: string): string {
  return `http://127.0.0.1:${port.toString()}${path}`;
}

async function readStreamUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timed out waiting for SSE data')), 2_000);
    timer.unref();
  });
  try {
    return await Promise.race([
      (async () => {
        while (!predicate(text)) {
          const next = await reader.read();
          if (next.done) throw new Error('SSE stream closed before expected data arrived');
          text += decoder.decode(next.value, { stream: true });
        }
        return text;
      })(),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

test('HTTP Plugin dispatches a validated request and returns receipt identity', async (t) => {
  const harness = createContext();
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  assert.deepEqual(plugin.toolkits, []);
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const address = plugin.address();
  assert.ok(address);

  const response = await fetch(pluginUrl(address.port, '/dispatch'), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${AUTH_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      petId: 'planner',
      request: 'plan this work',
      idempotencyKey: 'retry-1',
    }),
  });

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), {
    petId: 'planner',
    invocationId: 'invocation-1',
  });
  assert.deepEqual(harness.requests, [{
    petId: 'planner',
    request: 'plan this work',
    idempotencyKey: 'retry-1',
  }]);
});

test('HTTP Plugin exposes Studio Pet registrations without Agent-private actor fields', async (t) => {
  const harness = createContext({
    pets: [{
      petId: 'planner',
      name: 'Planner',
      definitionId: 'planner', channelId: 'channel-one', createdAt: 't',
    }],
  });
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const address = plugin.address();
  assert.ok(address);

  const response = await fetch(pluginUrl(address.port, '/pets'), {
    headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { pets: harness.context.listPets() });
});

test('HTTP Plugin manages Pets through Studio and maps Pet errors to statuses', async (t) => {
  const records: StudioPet[] = [];
  const calls: unknown[][] = [];
  const pets: StudioPets = {
    removeChannelInstances: async () => { throw new Error('not used'); },
    list: async () => records,
    get: async (petId) => records.find(pet => pet.petId === petId),
    definitions: () => [{ definitionId: 'developer', name: 'Developer' }],
    create: async (input) => {
      calls.push(['create', input]);
      if (records.some(pet => pet.petId === input.petId)) throw new StudioPetError('exists', 'exists');
      const pet = { petId: input.petId as string, definitionId: input.definitionId as string, name: input.name as string, channelId: input.channelId as string, createdAt: 't' };
      records.push(pet);
      return pet;
    },
    closeInstance: async () => { throw new Error('not used'); },
    reopenInstance: async () => { throw new Error('not used'); },
    removeInstance: async () => { throw new Error('not used'); },
    rename: async (petId, name) => { calls.push(['rename', petId, name]); throw new StudioPetError('missing', 'not_found'); },
    credentials: {
      unlocked: () => true,
      list: async (petId) => { calls.push(['credentials', petId]); return [{ envName: 'GH_TOKEN', updatedAt: 't' }]; },
      set: async (input) => {
        calls.push(['set-credential', input]);
        if (input.petId === 'locked') throw new StudioPetError('locked', 'locked');
        return { envName: input.envName as string, updatedAt: 't' };
      },
      remove: async (input) => { calls.push(['unset-credential', input]); return { removed: true }; },
    },
  };
  const harness = createContext();
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start({ ...harness.context, pets });
  t.after(() => plugin.stop());
  const port = plugin.address()!.port;
  const send = (path: string, body?: unknown) => fetch(pluginUrl(port, path), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${AUTH_TOKEN}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  const input = { petId: 'dev-a', definitionId: 'developer', name: 'Dev A', channelId: 'channel-one', responsibility: 'Maintain the TS migration.' };
  const created = await send('/pets', input);
  assert.equal(created.status, 201);
  const createdPet = (await created.json()).pet;
  assert.equal(createdPet.petId, 'dev-a');
  assert.equal(createdPet.channelId, 'channel-one');
  assert.equal('responsibility' in createdPet, false);
  assert.deepEqual(calls[0], ['create', input]);
  assert.equal((await send('/pets', { petId: 'dev-a', definitionId: 'developer', name: 'Again', channelId: 'channel-one' })).status, 409);
  assert.equal((await send('/pets/rename', { petId: 'ghost', name: 'X' })).status, 404);
  assert.deepEqual(calls.map(([action]) => action), ['create', 'create', 'rename']);

  // Credential values go in and never come back out.
  const set = await send('/pet-credentials', { petId: 'dev-a', envName: 'GH_TOKEN', value: 'fake-secret' });
  assert.equal(set.status, 200);
  assert.deepEqual(await set.json(), { credential: { envName: 'GH_TOKEN', updatedAt: 't' } });
  assert.equal((await send('/pet-credentials', { petId: 'locked', envName: 'GH_TOKEN', value: 'fake-secret' })).status, 503);
  assert.deepEqual(await (await send('/pet-credentials?petId=dev-a')).json(), {
    unlocked: true, credentials: [{ envName: 'GH_TOKEN', updatedAt: 't' }],
  });
  assert.deepEqual(await (await send('/pet-credentials/remove', { petId: 'dev-a', envName: 'GH_TOKEN' })).json(), { removed: true });
  assert.deepEqual(calls.slice(3), [
    ['set-credential', { petId: 'dev-a', envName: 'GH_TOKEN', value: 'fake-secret' }],
    ['set-credential', { petId: 'locked', envName: 'GH_TOKEN', value: 'fake-secret' }],
    ['credentials', 'dev-a'],
    ['unset-credential', { petId: 'dev-a', envName: 'GH_TOKEN' }],
  ]);
  assert.deepEqual(await (await send('/pet-definitions')).json(), { definitions: [{ definitionId: 'developer', name: 'Developer' }] });
  // The listing is the live Pets Studio reports, not the management records.
  assert.deepEqual(await (await send('/pets')).json(), { pets: [] });
});

test('HTTP Pet lifecycle routes distinguish records and await confirmed Close and permanent Remove', async (t) => {
  const records: StudioPet[] = [
    { petId: 'open', definitionId: 'developer', channelId: 'one', name: 'Open', createdAt: 't' },
    { petId: 'closed', definitionId: 'developer', channelId: 'one', name: 'Closed', createdAt: 't', closedAt: 't2' },
    { petId: 'to-close', definitionId: 'developer', channelId: 'one', name: 'To close', createdAt: 't' },
    { petId: 'removed', definitionId: 'developer', channelId: 'one', name: 'Removed', createdAt: 't', removedAt: 't3' },
  ];
  let finishStop!: () => void;
  const stopped = new Promise<void>(resolve => { finishStop = resolve; });
  let finishClose!: () => void;
  const closedStop = new Promise<void>(resolve => { finishClose = resolve; });
  const calls: unknown[][] = [];
  const get = (petId: unknown) => {
    const pet = records.find(item => item.petId === petId);
    if (!pet) throw new StudioPetError('missing', 'not_found');
    return pet;
  };
  const pets: StudioPets = {
    removeChannelInstances: async () => { throw new Error('not used'); },
    list: async () => records, get: async id => get(id), definitions: () => [],
    create: async () => { throw new Error('not used'); },
    rename: async () => { throw new Error('not used'); },
    closeInstance: async (id, options) => {
      calls.push(['close', id, options]);
      if (id === 'busy') throw new StudioPetError('stop failed; not closed', 'busy');
      const pet = get(id);
      if (!options?.confirmStop) throw new StudioPetError('confirmation required', 'confirmation_required');
      await closedStop; pet.closedAt = 't5'; return pet;
    },
    reopenInstance: async id => {
      calls.push(['reopen', id]); const pet = get(id);
      if (pet.removedAt) throw new StudioPetError('permanently removed', 'invalid');
      delete pet.closedAt; return pet;
    },
    removeInstance: async (id, options) => {
      calls.push(['remove', id, options]);
      if (id === 'busy') throw new StudioPetError('stop failed; not removed', 'busy');
      const pet = get(id);
      if (!pet.closedAt && !options?.confirmStop) throw new StudioPetError('confirmation required', 'confirmation_required');
      if (id === 'open') await stopped;
      pet.removedAt = 't4'; return pet;
    },
    credentials: {
      unlocked: () => false, list: async () => [],
      set: async () => { throw new Error('not used'); }, remove: async () => ({ removed: false }),
    },
  };
  const harness = createContext({ pets: [{ petId: 'open', name: 'Open', channelId: 'one', definitionId: 'developer', createdAt: 't' }] });
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start({ ...harness.context, pets }); t.after(() => plugin.stop());
  const port = plugin.address()!.port;
  const send = (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => fetch(pluginUrl(port, path), {
    method, headers: { Authorization: `Bearer ${AUTH_TOKEN}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.deepEqual(await (await send('/pets')).json(), { pets: harness.context.listPets() });
  assert.deepEqual(await (await send('/pets/records')).json(), { pets: records });
  assert.equal((await send('/pets/records', {})).status, 405);
  for (const path of ['/pets/close', '/pets/reopen', '/pets/remove']) assert.equal((await send(path)).status, 405);
  assert.equal((await send('/pets/remove', { petId: 'open' })).status, 409);
  assert.equal((await send('/pets/remove', { petId: 'open', confirmStop: 'true' })).status, 400);
  assert.equal((await send('/pets/close', { petId: 'to-close' })).status, 409);
  assert.equal((await send('/pets/close', { petId: 'to-close', confirmStop: 'true' })).status, 400);
  assert.equal((await send('/pets/close', { petId: 'busy', confirmStop: true })).status, 409);
  assert.equal((await send('/pets/reopen', { petId: 'missing' })).status, 404);
  assert.equal((await send('/pets/reopen', { petId: 'removed' })).status, 400);
  assert.equal((await send('/pets/remove', { petId: 'busy', confirmStop: true })).status, 409);
  assert.equal(get('open').removedAt, undefined);
  let completed = false;
  const removal = send('/pets/remove', { petId: 'open', confirmStop: true }).then(response => { completed = true; return response; });
  for (let i = 0; i < 100 && !calls.some(call => call[0] === 'remove' && call[1] === 'open' && (call[2] as { confirmStop?: boolean })?.confirmStop); i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(calls.some(call => call[0] === 'remove' && call[1] === 'open' && (call[2] as { confirmStop?: boolean })?.confirmStop), 'confirmed removal reached the registry');
  assert.equal(completed, false, 'HTTP does not claim removal after merely requesting a stop');
  assert.equal(get('open').removedAt, undefined);
  finishStop();
  const removed = await removal;
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).pet.removedAt, 't4');
  let closeCompleted = false;
  const closing = send('/pets/close', { petId: 'to-close', confirmStop: true }).then(response => { closeCompleted = true; return response; });
  for (let i = 0; i < 100 && !calls.some(call => call[0] === 'close' && (call[2] as { confirmStop?: boolean })?.confirmStop && call[1] === 'to-close'); i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(calls.some(call => call[0] === 'close' && call[1] === 'to-close' && (call[2] as { confirmStop?: boolean })?.confirmStop));
  assert.equal(closeCompleted, false, 'HTTP does not claim Close while the stop is unsettled');
  assert.equal(get('to-close').closedAt, undefined);
  assert.equal(get('to-close').removedAt, undefined);
  finishClose();
  const closed = await closing;
  assert.equal(closed.status, 200);
  const closedPet = (await closed.json()).pet;
  assert.equal(closedPet.closedAt, 't5');
  assert.equal(closedPet.removedAt, undefined);
  const reopenedClose = await send('/pets/reopen', { petId: 'to-close' });
  assert.equal(reopenedClose.status, 200);
  assert.equal((await reopenedClose.json()).pet.closedAt, undefined);
  const reopened = await send('/pets/reopen', { petId: 'closed' });
  assert.equal(reopened.status, 200);
  assert.equal((await reopened.json()).pet.closedAt, undefined);
  assert.deepEqual(calls.at(-1), ['reopen', 'closed']);
});

test('HTTP Plugin requires bearer auth and an explicitly allowed browser origin', async (t) => {
  const harness = createContext();
  const plugin = createStudioHttpPlugin({
    port: 0,
    authToken: AUTH_TOKEN,
    allowedOrigins: ['http://localhost:3000'],
  });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const address = plugin.address();
  assert.ok(address);
  const url = pluginUrl(address.port, '/dispatch');

  const unauthorized = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ petId: 'planner', request: 'x' }),
  });
  assert.equal(unauthorized.status, 401);

  const forbidden = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${AUTH_TOKEN}`,
      'Content-Type': 'application/json',
      Origin: 'https://evil.example',
    },
    body: JSON.stringify({ petId: 'planner', request: 'x' }),
  });
  assert.equal(forbidden.status, 403);

  const preflight = await fetch(url, {
    method: 'OPTIONS',
    headers: {
      Origin: 'http://localhost:3000',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization,content-type',
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:3000');
  assert.match(preflight.headers.get('access-control-allow-headers') ?? '', /Authorization/);
});

test('HTTP Plugin validates media type, body size, dispatch shape, and domain rejection', async (t) => {
  const harness = createContext({
    dispatch: async () => { throw new Error('unknown pet'); },
  });
  const plugin = createStudioHttpPlugin({
    port: 0,
    authToken: AUTH_TOKEN,
    maxBodyBytes: 128,
  });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const address = plugin.address();
  assert.ok(address);
  const url = pluginUrl(address.port, '/dispatch');
  const authorization = { Authorization: `Bearer ${AUTH_TOKEN}` };

  const wrongMediaType = await fetch(url, {
    method: 'POST',
    headers: authorization,
    body: '{}',
  });
  assert.equal(wrongMediaType.status, 415);

  const invalid = await fetch(url, {
    method: 'POST',
    headers: { ...authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ petId: 'planner' }),
  });
  assert.equal(invalid.status, 400);

  const oversized = await fetch(url, {
    method: 'POST',
    headers: { ...authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ value: 'x'.repeat(256) }),
  });
  assert.equal(oversized.status, 413);

  const rejected = await fetch(url, {
    method: 'POST',
    headers: { ...authorization, 'Content-Type': 'application/json' },
    body: JSON.stringify({ petId: 'missing', request: 'x' }),
  });
  assert.equal(rejected.status, 422);
  assert.deepEqual(await rejected.json(), { error: 'unknown pet' });
});

test('HTTP Plugin rejects Host-trusted session and scope fields from the wire', async (t) => {
  const harness = createContext();
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const address = plugin.address();
  assert.ok(address);

  for (const claim of [
    { scope: { namespace: 'channel', id: 'channel-1' } },
    { session: { id: 'planner:12345678' } },
    { session: { id: 'planner:12345678', create: true }, scope: { namespace: 'channel', id: 'channel-1' } },
  ]) {
    const response: Response = await fetch(pluginUrl(address.port, '/dispatch'), {
      method: 'POST',
      headers: { Authorization: `Bearer ${AUTH_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ petId: 'planner', request: 'publish elsewhere', ...claim }),
    });
    assert.equal(response.status, 400);
  }
  assert.deepEqual(harness.requests, []);
});

test('HTTP Plugin dispatches contributed routes through its shared Hono middleware', async (t) => {
  const harness = createContext();
  let routes: StudioHttpRoutesHook | undefined;
  harness.context.hooks = {
    expose: (hookName, hook) => {
      assert.equal(hookName, 'routes');
      routes = hook as StudioHttpRoutesHook;
      return () => {
        routes = undefined;
      };
    },
    contribute: () => () => undefined,
  };
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  assert.ok(routes);
  const unregister = routes.register({
    method: 'GET',
    path: '/plugin-status',
    handle: ({ headers }) => ({
      kind: 'json',
      body: { accepted: headers.authorization === `Bearer ${AUTH_TOKEN}` },
    }),
  });
  const address = plugin.address();
  assert.ok(address);

  const response = await fetch(pluginUrl(address.port, '/plugin-status'), {
    headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accepted: true });

  const wrongMethod = await fetch(pluginUrl(address.port, '/plugin-status'), {
    method: 'POST',
    headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET, OPTIONS');

  unregister();
  const unregistered = await fetch(pluginUrl(address.port, '/plugin-status'), {
    headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
  });
  assert.equal(unregistered.status, 404);
});

test('HTTP Plugin allows an explicitly route-authenticated external endpoint', async (t) => {
  const harness = createContext();
  let routes: StudioHttpRoutesHook | undefined;
  harness.context.hooks = {
    expose: (_hookName, hook) => {
      routes = hook as StudioHttpRoutesHook;
      return () => { routes = undefined; };
    },
    contribute: () => () => undefined,
  };
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  assert.ok(routes);
  routes.register({
    method: 'POST',
    path: '/external-hook',
    authorization: 'route',
    handle: ({ headers }) => headers.authorization === 'Trigger external-secret'
      ? { kind: 'json', status: 202, body: { accepted: true } }
      : { kind: 'json', status: 401, body: { error: 'Unauthorized.' } },
  });
  const address = plugin.address();
  assert.ok(address);

  const accepted = await fetch(pluginUrl(address.port, '/external-hook'), {
    method: 'POST',
    headers: { Authorization: 'Trigger external-secret' },
  });
  assert.equal(accepted.status, 202);
  const rejected = await fetch(pluginUrl(address.port, '/external-hook'), { method: 'POST' });
  assert.equal(rejected.status, 401);

  const management = await fetch(pluginUrl(address.port, '/pets'));
  assert.equal(management.status, 401);
});

test('HTTP Plugin gives a route the exact request text for signature verification', async (t) => {
  const harness = createContext();
  let routes: StudioHttpRoutesHook | undefined;
  harness.context.hooks = {
    expose: (_hookName, hook) => {
      routes = hook as StudioHttpRoutesHook;
      return () => { routes = undefined; };
    },
    contribute: () => () => undefined,
  };
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  assert.ok(routes);
  routes.register({
    method: 'POST',
    path: '/signed-hook',
    authorization: 'route',
    handle: async ({ readText }) => ({ kind: 'text', body: await readText() }),
  });
  const address = plugin.address();
  assert.ok(address);

  const payload = '{"z":1, "a":[true,false]}';
  const response = await fetch(pluginUrl(address.port, '/signed-hook'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), payload);
});

test('HTTP Plugin projects live Studio events over SSE and releases the subscription on stop', async () => {
  const harness = createContext();
  const plugin = createStudioHttpPlugin({
    port: 0,
    authToken: AUTH_TOKEN,
    heartbeatIntervalMs: 60_000,
  });
  await plugin.start(harness.context);
  const address = plugin.address();
  assert.ok(address);
  assert.equal(harness.subscriberCount(), 1);

  const controller = new AbortController();
  const response = await fetch(pluginUrl(address.port, '/events'), {
    headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  assert.ok(response.body);
  const reader = response.body.getReader();
  await readStreamUntil(reader, (text) => text.includes(': connected'));

  const event: StudioEvent = {
    eventId: 'event-1',
    type: 'task.done',
    source: 'example-work',
    payload: { taskId: 'task-1' },
    occurredAt: '2026-08-23T00:00:00.000Z',
  };
  await harness.emit(event);
  const stream = await readStreamUntil(reader, (text) => text.includes('task.done'));
  assert.match(stream, /event: studio\.event/);
  assert.match(stream, /"source":"example-work"/);

  const resumed: StudioEvent = {
    eventId: 'event-2',
    type: 'dispatch.running',
    source: 'resident-pet',
    payload: { petId: 'planner', dispatchId: 'answer', resumesDispatchId: 'original', requestId: 'request-1' },
    occurredAt: event.occurredAt,
  };
  await harness.emit(resumed);
  const resumedStream = await readStreamUntil(reader, (text) => text.includes('event-2') && text.endsWith('\n\n'));
  const data = resumedStream.split('\n').find((line) => line.startsWith('data: '));
  assert.ok(data);
  assert.deepEqual(JSON.parse(data.slice(6)).payload, {
    petId: 'planner', invocationId: 'answer', resumesInvocationId: 'original', requestId: 'request-1',
  });
  assert.deepEqual(resumed.payload, {
    petId: 'planner', dispatchId: 'answer', resumesDispatchId: 'original', requestId: 'request-1',
  });

  await plugin.stop();
  assert.equal(plugin.address(), null);
  assert.equal(harness.subscriberCount(), 0);
  controller.abort();
});

test('HTTP Plugin rejects invalid security and resource options eagerly', () => {
  for (const options of [{ maxUploadBytes: 0 }, { maxUploadBytes: 100 * 1024 * 1024 + 1 },
    { uploadTimeoutMs: 0 }, { uploadTimeoutMs: NaN }, { uploadTimeoutMs: 15_001 }]) {
    assert.throws(() => createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN, ...options }));
  }
  assert.throws(
    () => createStudioHttpPlugin({ port: -1, authToken: AUTH_TOKEN }),
    /port must be an integer/,
  );
  assert.throws(
    () => createStudioHttpPlugin({ port: 0, authToken: 'short' }),
    /at least 16 characters/,
  );
  assert.throws(
    () => createStudioHttpPlugin({
      port: 0,
      authToken: AUTH_TOKEN,
      allowedOrigins: ['file:///tmp/frontend.html'],
    }),
    /must be an HTTP\(S\) origin/,
  );
});

function sessionHarness() {
  const harness = createContext();
  const reviews: unknown[] = [];
  const reads: unknown[] = [];
  const listeners = new Set<(message: unknown) => void>();
  const snapshot = { version: 5, session: { sessionId: 'pet:0000000b', kind: 'chat', timeline: [], activeRun: null, pendingInterrupt: null } };
  const notFound = (sessionId: string) => Object.assign(new Error(`no ${sessionId}`), { code: 'session_not_found' });
  harness.context.petSessions = {
    snapshot: async (_petId, sessionId, options) => {
      reads.push(['snapshot', options]);
      if (sessionId !== 'pet:0000000b') throw notFound(sessionId);
      return snapshot as never;
    },
    observe: async (_petId, sessionId, listener, options) => {
      reads.push(['observe', options]);
      if (sessionId !== 'pet:0000000b') throw notFound(sessionId);
      listener({ type: 'session.snapshot.result', requestId: 'first', snapshot } as never);
      const forward = (message: unknown) => listener(message as never);
      listeners.add(forward);
      return () => { listeners.delete(forward); };
    },
  };
  harness.context.dispatchReview = async (petId, sessionId, request) => {
    if (sessionId !== 'pet:0000000b') throw notFound(sessionId);
    if (request.requestId === 'busy' || request.requestId === 'closed') {
      throw Object.assign(new Error(`refused: ${request.requestId}`), {
        code: request.requestId === 'busy' ? 'session_busy' : 'review_closed',
      });
    }
    reviews.push({ petId, sessionId, request });
  };
  return { harness, reviews, reads, listeners, publish: (message: unknown) => { for (const listener of listeners) listener(message); } };
}

test('HTTP Plugin reads and follows one exact Pet session', async (t) => {
  const { harness, listeners, publish } = sessionHarness();
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const address = plugin.address();
  assert.ok(address);
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };

  const snapshot = await fetch(pluginUrl(address.port, '/pet-sessions/snapshot?petId=pet&sessionId=pet%3A0000000b'), { headers });
  assert.equal(snapshot.status, 200);
  assert.equal((await snapshot.json()).snapshot.session.sessionId, 'pet:0000000b');

  const missing = await fetch(pluginUrl(address.port, '/pet-sessions/snapshot?petId=pet&sessionId=pet%3Adeadbeef'), { headers });
  assert.equal(missing.status, 404);
  const incomplete = await fetch(pluginUrl(address.port, '/pet-sessions/snapshot?petId=pet'), { headers });
  assert.equal(incomplete.status, 400);
  const unknownStream = await fetch(pluginUrl(address.port, '/pet-sessions/events?petId=pet&sessionId=pet%3Adeadbeef'), { headers });
  assert.equal(unknownStream.status, 404);

  const abort = new AbortController();
  const stream = await fetch(pluginUrl(address.port, '/pet-sessions/events?petId=pet&sessionId=pet%3A0000000b'), { headers, signal: abort.signal });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  const first = await readStreamUntil(reader, (text) => text.includes('session.snapshot.result'));
  assert.match(first, /event: agent\.session/);
  publish({ type: 'event', requestId: 'r1', event: { type: 'run.started', requestId: 'r1', initiator: 'host' } });
  const next = await readStreamUntil(reader, (text) => text.includes('run.started'));
  assert.match(next, /"requestId":"r1"/);
  abort.abort();
  await reader.cancel().catch(() => undefined);
  for (let attempt = 0; attempt < 100 && listeners.size; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(listeners.size, 0);
});

test('HTTP Plugin passes a session read\'s timeline limit to the Host', async (t) => {
  const { harness, reads } = sessionHarness();
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const address = plugin.address();
  assert.ok(address);
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };
  const base = '?petId=pet&sessionId=pet%3A0000000b';

  assert.equal((await fetch(pluginUrl(address.port, `/pet-sessions/snapshot${base}`), { headers })).status, 200);
  assert.equal((await fetch(pluginUrl(address.port, `/pet-sessions/snapshot${base}&timelineLimit=100`), { headers })).status, 200);
  for (const bad of ['0', '-1', '1.5', 'ten', '']) {
    const refused: Response = await fetch(pluginUrl(address.port, `/pet-sessions/snapshot${base}&timelineLimit=${bad}`), { headers });
    assert.equal(refused.status, 400, bad);
  }
  const abort = new AbortController();
  const stream = await fetch(pluginUrl(address.port, `/pet-sessions/events${base}&timelineLimit=50`), { headers, signal: abort.signal });
  assert.equal(stream.status, 200);
  abort.abort();
  await stream.body?.cancel().catch(() => undefined);
  assert.deepEqual(reads, [['snapshot', {}], ['snapshot', { timelineLimit: 100 }], ['observe', { timelineLimit: 50 }]]);
});

test('history GET validates limit and cursor and distinguishes stale cursor from unsupported route', async (t) => {
  const { harness } = sessionHarness();
  harness.context.petSessions!.history = async (pet, session, { before, limit }) => {
    assert.equal(pet, 'pet');
    if (session !== 'pet:0000000b') throw Object.assign(new Error(), { code: 'session_not_found' });
    if (before !== 'cursor +/=%') throw Object.assign(new Error('Stale cursor'), { code: 'history_cursor_unavailable' });
    assert.equal(limit, 25);
    return { entries: [{ id: 'earlier', type: 'message', role: 'user', text: 'old', status: 'completed' }], omitted: 0 };
  };
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const port = plugin.address()!.port;
  const path = '/pet-sessions/history?petId=pet&sessionId=pet%3A0000000b';
  const url = (tail: string) => pluginUrl(port, path + tail);
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };
  const valid = '&before=cursor%20%2B%2F%3D%25&limit=25';
  assert.equal((await fetch(url(valid))).status, 401);
  const response = await fetch(url(valid), { headers });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    petId: 'pet', sessionId: 'pet:0000000b', before: 'cursor +/=%',
    entries: [{ id: 'earlier', type: 'message', role: 'user', text: 'old', status: 'completed' }], omitted: 0,
  });
  for (const tail of ['', '&before=abc&limit=0', '&before=abc&limit=501']) {
    assert.equal((await fetch(url(tail), { headers })).status, 400);
  }
  assert.equal((await fetch(url('&before=stale'), { headers })).status, 409);
  const missing = await fetch(url(valid).replace('0000000b', 'deadbeef'), { headers });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: 'Session does not exist for this Pet.' });
});

for (const route of ['/dispatch', '/pet-sessions/review']) {
  test('HTTP Plugin accepts only an exact review answer via ' + route, async (t) => {
    const { harness, reviews } = sessionHarness();
    const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
    await plugin.start(harness.context);
    t.after(() => plugin.stop());
    const address = plugin.address();
    assert.ok(address);
    const post = (body: unknown) => fetch(pluginUrl(address.port, route), {
      method: 'POST',
      headers: { Authorization: `Bearer ${AUTH_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const answer = {
      ...(route === '/dispatch' ? { kind: 'review' } : {}),
      petId: 'pet', sessionId: 'pet:0000000b', requestId: 'review-1', interruptId: 'interrupt-1',
      value: { decisions: [{ interactionId: 'review-1', selectedOptionId: 'approve', input: { message: 'ok' } }] },
    };

    const accepted = await post(answer);
    assert.equal(accepted.status, 202);
    assert.deepEqual(await accepted.json(), { requestId: 'review-1' });
    assert.deepEqual(reviews, [{
      petId: 'pet', sessionId: 'pet:0000000b',
      request: { requestId: 'review-1', interruptId: 'interrupt-1', value: answer.value },
    }]);

    for (const body of [
      { ...answer, type: 'chat_request', message: 'hi' },
      { ...answer, kind: route === '/dispatch' ? undefined : 'review' },
      { ...answer, request: 'yes' },
      { ...answer, scope: { namespace: 'channel', id: 'c' } },
      { ...answer, value: { action: 'cancel' } },
      { ...answer, value: { decisions: [] } },
      { ...answer, value: { decisions: [{ interactionId: 'review-1' }] } },
      { petId: 'pet', sessionId: 'pet:0000000b', type: 'session.resume', requestId: 'x' },
    ]) {
      assert.equal((await post(body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await post({ ...answer, sessionId: 'pet:deadbeef' })).status, 404);
    // A refused answer is told now, with the Host's reason, instead of a 202.
    for (const requestId of ['busy', 'closed']) {
      const refused = await post({ ...answer, requestId });
      assert.equal(refused.status, 409);
      assert.deepEqual(await refused.json(), { error: `refused: ${requestId}` });
    }
    assert.equal(reviews.length, 1);
    assert.deepEqual(harness.requests, [], 'no fallback to ordinary work');
  });
}

test('ordinary dispatch text and metadata never authorize review', async (t) => {
  const { harness, reviews } = sessionHarness();
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const input = { petId: 'pet', request: '同意', metadata: { kind: 'review', interruptId: 'i' } };
  const response = await fetch(pluginUrl(plugin.address()!.port, '/dispatch'), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + AUTH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  assert.equal(response.status, 202);
  assert.deepEqual(harness.requests, [input]);
  assert.deepEqual(reviews, []);
});

test('HTTP Plugin reports session access as unavailable without a session port', async (t) => {
  const harness = createContext();
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  const address = plugin.address();
  assert.ok(address);
  const response = await fetch(pluginUrl(address.port, '/pet-sessions/snapshot?petId=pet&sessionId=s'), {
    headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
  });
  assert.equal(response.status, 503);
});

test('HTTP Plugin authenticates Studio clients: the Host token has the global API, other clients only client routes', async (t) => {
  const storage = createStudioStorage({ kind: 'sqlite', path: ':memory:' });
  t.after(() => storage.close());
  const harness = createContext();
  harness.context.clients = new StudioClients(async () => new KyselyClientStore(
    await storage.open<ClientDatabase>('studio', clientMigrations),
  ));
  let routes: StudioHttpRoutesHook | undefined;
  harness.context.hooks = {
    expose: (_hookName, hook) => {
      routes = hook as StudioHttpRoutesHook;
      return () => { routes = undefined; };
    },
    contribute: () => () => undefined,
  };
  const plugin = createStudioHttpPlugin({ port: 0, authToken: AUTH_TOKEN });
  await plugin.start(harness.context);
  t.after(() => plugin.stop());
  assert.ok(routes);
  routes.register({ method: 'GET', path: '/whoami', authorization: 'client', handle: ({ principal }) => ({ kind: 'json', body: principal }) });
  routes.register({ method: 'GET', path: '/studio-only', handle: ({ principal }) => ({ kind: 'json', body: principal }) });
  const address = plugin.address();
  assert.ok(address);
  const call = (path: string, token: string, body?: unknown) => fetch(pluginUrl(address.port, path), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  // The Host token is the local client, registered on start.
  assert.deepEqual(await (await call('/whoami', AUTH_TOKEN)).json(), { clientId: 'local', scope: 'studio' });
  assert.deepEqual(await (await call('/studio-only', AUTH_TOKEN)).json(), { clientId: 'local', scope: 'studio' });
  const listed = await (await call('/clients', AUTH_TOKEN)).json() as { clients: Array<{ clientId: string; label: string }>; localClientId: string };
  assert.deepEqual([listed.localClientId, listed.clients.map((client) => [client.clientId, client.label])], ['local', [['local', null]]]);

  const created = await call('/clients', AUTH_TOKEN, { clientId: 'alice', label: 'Alice' });
  assert.equal(created.status, 201);
  const { client, key } = await created.json() as { client: { clientId: string; label: string }; key: string };
  assert.deepEqual([client.clientId, client.label], ['alice', 'Alice']);
  assert.match(key, /^pps_/);
  assert.equal((await call('/clients', AUTH_TOKEN, { clientId: 'alice', label: 'Again' })).status, 409);
  assert.equal((await call('/clients', AUTH_TOKEN, { clientId: 'bad id', label: 'Bad' })).status, 400);

  assert.deepEqual(await (await call('/whoami', key)).json(), { clientId: 'alice', scope: 'client' });
  for (const path of ['/studio-only', '/clients', '/dispatch/queues', '/events', '/pet-sessions/snapshot', '/pet-credentials?petId=local', '/pets/records']) {
    assert.equal((await call(path, key)).status, 403, path);
  }
  for (const path of ['/dispatch', '/pet-sessions/review']) {
    const answer = { ...(path === '/dispatch' ? { kind: 'review' } : {}), petId: 'pet',
      sessionId: 's', requestId: 'q', interruptId: 'i', value: { decisions: [{ interactionId: 'a', selectedOptionId: 'approve' }] } };
    assert.equal((await call(path, key, answer)).status, 403, path);
  }
  for (const path of ['/pet-credentials', '/pet-credentials/remove', '/pets/close', '/pets/reopen', '/pets/remove']) {
    assert.equal((await call(path, key, { petId: 'local', envName: 'GH_TOKEN', value: 'fake' })).status, 403, path);
  }
  // A client may learn who it is and read the Pet directory (registration only).
  assert.deepEqual(await (await call('/me', key)).json(), { clientId: 'alice', scope: 'client', displayName: 'Alice', avatarDataUrl: null });
  assert.deepEqual(await (await call('/me', AUTH_TOKEN)).json(), { clientId: 'local', scope: 'studio', displayName: null, avatarDataUrl: null });
  const avatar = 'data:image/jpeg;base64,/9j//9k=';
  const profile = await call('/me/profile', key, { clientId: 'local', displayName: 'Alice', avatarDataUrl: avatar });
  assert.equal(profile.status, 200);
  assert.deepEqual(await profile.json(), { clientId: 'alice', scope: 'client', displayName: 'Alice', avatarDataUrl: avatar });
  assert.equal((await (await call('/me', key)).json() as { avatarDataUrl: string }).avatarDataUrl, avatar);
  assert.equal((await (await call('/me', AUTH_TOKEN)).json() as { avatarDataUrl: null }).avatarDataUrl, null);
  assert.ok(!(await (await call('/clients', AUTH_TOKEN)).text()).includes(avatar));
  for (const invalid of ['https://example.com/avatar.jpg', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:image/jpeg;base64,AAAA']) {
    assert.equal((await call('/me/profile', key, { displayName: 'Do not save', avatarDataUrl: invalid })).status, 400);
  }
  assert.equal((await call('/me/profile', key, { displayName: 'Too large', avatarDataUrl: 'A'.repeat(100_000) })).status, 413);
  assert.equal((await (await call('/me', key)).json() as { displayName: string }).displayName, 'Alice');
  assert.equal((await (await call('/me/profile', key, { displayName: 'Alice Renamed' })).json() as { avatarDataUrl: string }).avatarDataUrl, avatar);
  assert.equal((await (await call('/me/profile', key, { displayName: 'Alice', avatarDataUrl: null })).json() as { avatarDataUrl: null }).avatarDataUrl, null);
  assert.equal((await call('/pets', key)).status, 200);
  assert.equal((await call('/pets', key, {})).status, 403, 'only the listed methods are open');
  assert.equal((await call('/whoami', `${key}x`)).status, 401);

  const second = await call('/clients/keys', AUTH_TOKEN, { clientId: 'alice' });
  assert.equal(second.status, 201);
  const { key: secondKey } = await second.json() as { key: string };
  assert.equal((await call('/whoami', secondKey)).status, 200);
  assert.equal((await call('/clients/keys', AUTH_TOKEN, { clientId: 'nobody' })).status, 404);

  assert.equal((await call('/clients/revoke', AUTH_TOKEN, { clientId: 'local' })).status, 400);
  assert.equal((await call('/clients/keys', AUTH_TOKEN, { clientId: 'local' })).status, 400);
  const revoked = await call('/clients/revoke', AUTH_TOKEN, { clientId: 'alice' });
  assert.ok((await revoked.json() as { client: { revokedAt?: string } }).client.revokedAt);
  assert.equal((await call('/whoami', key)).status, 401);
  assert.equal((await call('/whoami', secondKey)).status, 401);
  assert.equal((await call('/clients/keys', AUTH_TOKEN, { clientId: 'alice' })).status, 404);
});
