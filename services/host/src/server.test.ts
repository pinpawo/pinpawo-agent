import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { buildReviewSpec } from '@pinpawo/pet-agent';
import { HostGraphService } from './agent/agentGraphService';
import type { AgentChannelSetup } from './agent/agentChannel';
import { startLocalStdioServer } from './chatStdioServer';
import {
  startHostServer,
  type ServerDeps,
} from './server';
import { buildHostRuntimeConfig } from './config/runtimeConfig';
import { createTestModelServerDeps } from './testing/modelProfiles';

test('local server close is idempotent and releases its listening port', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'pinpawo-local-server-'));
  const deps = createDeps(workdir);
  const first = await startHostServer(0, deps, {
    authToken: 'local-server-lifecycle-token',
  });

  try {
    assert.ok(first.port > 0);
    first.close();
    first.close();
    await first.closed;

    const restarted = await startHostServer(first.port, deps, {
      authToken: 'local-server-lifecycle-token',
    });
    try {
      assert.equal(restarted.port, first.port);
    } finally {
      restarted.close();
      await restarted.closed;
    }
  } finally {
    first.close();
    await first.closed;
    rmSync(workdir, { recursive: true, force: true });
  }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

for (const transport of ['WebSocket', 'stdio']) {
  test(`${transport} shutdown waits for an admitted review turn to settle`, { timeout: 10_000 }, async t => {
    const workdir = mkdtempSync(join(tmpdir(), 'pinpawo-close-run-'));
    const running = deferred();
    const settling = deferred();
    const release = deferred();
    const order: string[] = [];
    const review = buildReviewSpec({ id: 'r', view: { kind: 'plain', body: 'Approve?' },
      options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }] });
    const service = HostGraphService.prototype;
    t.mock.method(service, 'readThreadState', async () => ({
      messages: [], currentPlan: null,
      pendingInterrupt: { interruptId: 'pending', payload: { kind: 'human_review', reviews: [review] } },
    }));
    t.mock.method(service, 'stream', async function* (setup: AgentChannelSetup) {
      yield [[], 'values', { runId: 'run' }];
      running.resolve();
      await once(setup.input.signal!, 'abort');
      order.push('drained');
    });
    t.mock.method(service, 'settleAbortedRun', async () => null);
    t.mock.method(service, 'endRun', async () => {
      settling.resolve();
      await release.promise;
      order.push('settled');
      return null;
    });
    const authToken = 'local-server-settlement-token';
    const input = new PassThrough();
    const deps = createDeps(workdir);
    const server = transport === 'WebSocket'
      ? await startHostServer(0, deps, { authToken })
      : startLocalStdioServer(deps, { input, output: new PassThrough() });
    const closed = server.closed.then(() => order.push('closed'));
    const client = 'port' in server
      ? new WebSocket(`ws://127.0.0.1:${server.port}`, { headers: { Authorization: `Bearer ${authToken}` } })
      : null;
    t.after(async () => {
      release.resolve();
      client?.terminate();
      server.close();
      await closed;
      rmSync(workdir, { recursive: true, force: true });
    });
    const message = JSON.stringify({ type: 'interrupt.resume', requestId: 'request', interruptId: 'pending',
      value: { decisions: [{ interactionId: 'r', selectedOptionId: 'approve' }] } });
    if (client) {
      await once(client, 'open');
      client.send(message);
    } else input.write(message + '\n');
    await running.promise;
    // A lost connection alone leaves the accepted review running.
    if (client) {
      client.close();
      await once(client, 'close');
    } else input.end();
    await setImmediate();
    assert.deepEqual(order, []);
    server.close();
    await settling.promise;
    await setImmediate();
    assert.deepEqual(order, ['drained']);
    release.resolve();
    await closed;
    assert.deepEqual(order, ['drained', 'settled', 'closed']);
  });
}

function createDeps(workdir: string): ServerDeps {
  return {
    petId: 'pet-local-server-lifecycle',
    runtimeConfig: buildHostRuntimeConfig(workdir),
    ...createTestModelServerDeps({
      model: 'offline-lifecycle-model',
      apiKey: 'offline-lifecycle-key',
      baseUrl: 'http://127.0.0.1:1/v1',
    }),
  };
}
