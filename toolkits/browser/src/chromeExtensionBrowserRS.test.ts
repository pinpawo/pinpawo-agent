import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type BrowserBridgeStatus,
  type BrowserExtensionBridge,
} from './drivers/chromeExtension/bridge';
import { ChromeExtensionBrowserRS } from './chromeExtensionBrowserRS';
import type { BrowserRSCallContext } from './browserRS';
import type { BrowserRuntimeEvent } from './lifecycle/events';

function call(
  agentSessionId: string,
  workdir = process.cwd(),
): BrowserRSCallContext {
  return {
    agentSessionId,
    workdir,
  };
}

/**
 * The live-event half of a fake bridge: every navigate is reported readable
 * for the context that sent it.
 */
function readableNavigations() {
  const listeners = new Set<(event: BrowserRuntimeEvent) => void>();
  const generations = new Map<string, number>();
  return {
    beginNavigation(contextId: string) {
      const next = (generations.get(contextId) ?? 0) + 1;
      generations.set(contextId, next);
      return next;
    },
    currentNavigationGeneration(contextId: string) {
      return generations.get(contextId) ?? 0;
    },
    onRuntimeEvent(listener: (event: BrowserRuntimeEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onGenerationChanged() {
      return () => {};
    },
    reportReadable(params: Record<string, unknown>) {
      const contextId = String(params.browserContextId);
      const base = {
        contextId,
        tabId: 1,
        connectionGeneration: 1,
        targetGeneration: 1,
        navigationGeneration: generations.get(contextId) ?? 0,
      };
      setImmediate(() => {
        const past = Date.now() - 500;
        for (const listener of listeners) {
          listener({ ...base, timestamp: past, type: 'navigation.committed', url: String(params.url) });
          listener({ ...base, timestamp: past, type: 'document.ready', payload: { readyState: 'complete' } });
          listener({ ...base, timestamp: Date.now(), type: 'dom.changed', payload: { textLength: 42, textRevision: 1 } });
        }
      });
    },
  };
}

/** Fake bridges accept the start the RS makes before its first call. */
const lease = {
  async start() {},
  async stop() {},
};

test('the BrowserRS owns its bridge: start listens, dispose stops it', async () => {
  const lifecycle: string[] = [];
  const bridge = {
    async start() { lifecycle.push('start'); },
    async stop() { lifecycle.push('stop'); },
  } as unknown as BrowserExtensionBridge;
  const runtime = new ChromeExtensionBrowserRS({ bridge });

  await Promise.all([runtime.start(), runtime.start()]);
  assert.deepEqual(lifecycle, ['start']);
  await runtime.dispose();
  assert.deepEqual(lifecycle, ['start', 'stop']);
});

test('one Agent session keeps its Browser session when the call workdir changes', async (t) => {
  const contexts: unknown[] = [];
  const navigations = readableNavigations();
  const bridge = {
    ...lease,
    ...navigations,
    async sendCommand(command: string, params: Record<string, unknown>) {
      contexts.push(params.browserContextId);
      if (command === 'navigate') {
        navigations.reportReadable(params);
        return { ok: true };
      }
      return {
        title: 'Example',
        url: String(params.url ?? 'https://example.com/page'),
        tree: '- text: "Readable page"',
        treeLength: 23,
        refCount: 0,
        source: 'accessibility',
      };
    },
    getStatus() {
      return {
        listening: true,
        hostConnected: true,
        extensionConnected: true,
        debuggerAttached: true,
        targetAlive: true,
        connectionId: 'connection-1',
        extensionId: 'extension-1',
        activeTabId: 1,
        activeTabBinding: 'agent',
        userBoundOrigin: null,
        stateRevision: 1,
        capabilities: ['navigate'],
        socketPath: '/tmp/browser.sock',
      } satisfies BrowserBridgeStatus;
    },
  } as unknown as BrowserExtensionBridge;
  const runtime = new ChromeExtensionBrowserRS({ bridge });
  t.after(async () => await runtime.dispose());

  await runtime.open(call('thread-a', '/workspace/a'), 'https://example.com/a');
  await runtime.snapshot(call('thread-a', '/workspace/other'));
  const sessionA = new Set(contexts.splice(0));
  await runtime.open(call('thread-b', '/workspace/b'), 'https://example.com/b');
  const sessionB = new Set(contexts.splice(0));

  // Workdir is a per-call condition, not part of the session: thread-a kept
  // one browser context across the workdir change; thread-b has its own.
  assert.equal(sessionA.size, 1);
  assert.equal(sessionB.size, 1);
  assert.notDeepEqual([...sessionA], [...sessionB]);
});

test('BrowserRS refuses to create a session without an Agent session id', async (t) => {
  const runtime = new ChromeExtensionBrowserRS({ bridge: lease as unknown as BrowserExtensionBridge });
  t.after(async () => await runtime.dispose());

  await assert.rejects(
    runtime.open(call(''), 'https://example.com'),
    /requires an Agent session id/,
  );
});

function startupBridge(connected = false) {
  const live = readableNavigations();
  const navigations: string[] = [];
  let resolveHostObserved: () => void;
  const hostObserved = new Promise<void>((resolvePromise) => {
    resolveHostObserved = resolvePromise;
  });
  const status: BrowserBridgeStatus = {
    listening: true,
    hostConnected: connected,
    extensionConnected: connected,
    debuggerAttached: false,
    targetAlive: false,
    connectionId: null,
    extensionId: null,
    activeTabId: null,
    activeTabBinding: null,
    userBoundOrigin: null,
    stateRevision: null,
    capabilities: ['navigate', 'snapshot', 'detach'],
    socketPath: '/tmp/browser.sock',
  };
  const bridge = {
    ...lease,
    ...live,
    getStatus() {
      if (status.hostConnected && !status.extensionConnected) resolveHostObserved();
      return { ...status };
    },
    async sendCommand(command: string, params: Record<string, unknown>) {
      if (command === 'detach') return { ok: true };
      assert.ok(status.hostConnected && status.extensionConnected, `${command} requires extension registration`);
      if (command === 'navigate') {
        navigations.push(String(params.url));
        live.reportReadable(params);
        return { ok: true };
      }
      assert.equal(command, 'snapshot');
      return {
        title: 'Example',
        url: navigations.at(-1),
        tree: '- text: "Readable page"',
        treeLength: 23,
        refCount: 0,
        source: 'accessibility',
      };
    },
  } as unknown as BrowserExtensionBridge;
  return { bridge, status, navigations, hostObserved };
}

test('concurrent opens share Chrome startup and an aborted caller does not block the other', { timeout: 3_000 }, async (t) => {
  const { bridge, status, navigations, hostObserved } = startupBridge();
  let launches = 0;
  const runtime = new ChromeExtensionBrowserRS({
    bridge,
    chromeStartupTimeoutMs: 2_000,
    async launchChrome() {
      launches++;
      status.hostConnected = true;
    },
  });
  t.after(async () => await runtime.dispose());

  const abort = new AbortController();
  const cancelled = assert.rejects(
    runtime.open({ ...call('cancelled'), signal: abort.signal }, 'https://example.com/cancelled'),
    { code: 'browser_command_cancelled' },
  );
  const url = 'https://example.com/readable';
  const opening = runtime.open(call('continuing'), url);
  const register = async () => {
    await hostObserved;
    abort.abort();
    await cancelled;
    assert.deepEqual(navigations, []);
    status.extensionConnected = true;
  };

  const [snapshot] = await Promise.all([opening, register()]);
  assert.equal(JSON.parse(snapshot).url, url);
  assert.deepEqual(navigations, [url]);
  assert.equal(launches, 1);
});

test('a Chrome startup without extension registration returns a retryable disconnected error', async (t) => {
  const { bridge, status, navigations } = startupBridge();
  const runtime = new ChromeExtensionBrowserRS({
    bridge,
    chromeStartupTimeoutMs: 40,
    async launchChrome() {
      status.hostConnected = true;
    },
  });
  t.after(async () => await runtime.dispose());

  await assert.rejects(runtime.open(call('thread'), 'https://example.com/'), {
    code: 'browser_extension_disconnected',
    retryable: true,
  });
  assert.equal(status.hostConnected, true);
  assert.deepEqual(navigations, []);
});

test('an open with an already registered extension does not launch Chrome', async (t) => {
  const { bridge } = startupBridge(true);
  const runtime = new ChromeExtensionBrowserRS({
    bridge,
    async launchChrome() {
      assert.fail('the registered extension is already available');
    },
  });
  t.after(async () => await runtime.dispose());

  const url = 'https://example.com/';
  assert.equal(JSON.parse(await runtime.open(call('thread'), url)).url, url);
});

test('an unsupported URL is rejected without launching Chrome', async (t) => {
  const { bridge } = startupBridge();
  let launches = 0;
  const runtime = new ChromeExtensionBrowserRS({
    bridge,
    chromeStartupTimeoutMs: 40,
    async launchChrome() { launches++; },
  });
  t.after(async () => await runtime.dispose());

  await assert.rejects(runtime.open(call('thread'), 'chrome://extensions/'));
  assert.equal(launches, 0);
});

test('BrowserRS ensureSession is idempotent and never closed by use', async (t) => {
  const runtime = new ChromeExtensionBrowserRS({ bridge: lease as unknown as BrowserExtensionBridge });
  t.after(async () => await runtime.dispose());
  runtime.ensureSession('thread-1');
  runtime.ensureSession('thread-1');
  assert.deepEqual(runtime.status(), { available: true });
});

test('BrowserRS routes separate Agent sessions with distinct opaque extension context ids', async (t) => {
  const calls: Array<{ command: string; params: Record<string, unknown> }> = [];
  const status: BrowserBridgeStatus = {
    listening: true,
    hostConnected: true,
    extensionConnected: true,
    debuggerAttached: true,
    targetAlive: true,
    connectionId: 'connection-1',
    extensionId: 'extension-1',
    activeTabId: 1,
    activeTabBinding: 'agent',
    userBoundOrigin: null,
    stateRevision: 1,
    capabilities: ['navigate'],
    socketPath: '/tmp/browser.sock',
  };
  const live = readableNavigations();
  const bridge = {
    ...lease,
    ...live,
    async sendCommand(command: string, params: Record<string, unknown>) {
      calls.push({ command, params });
      if (command === 'navigate') {
        live.reportReadable(params);
        return { ok: true };
      }
      return {
        title: 'Example',
        url: String(params.url ?? 'https://example.com/page'),
        tree: '- text: "Readable page"',
        treeLength: 23,
        refCount: 0,
        source: 'accessibility',
      };
    },
    getStatus() {
      return status;
    },
  } as unknown as BrowserExtensionBridge;
  const runtime = new ChromeExtensionBrowserRS({ bridge });
  t.after(async () => await runtime.dispose());

  await runtime.open(call('thread-1'), 'https://example.com/first');
  await runtime.open(call('thread-2'), 'https://example.com/second');

  const navigations = calls.filter((call) => call.command === 'navigate');
  const firstContextId = navigations[0]?.params.browserContextId;
  const secondContextId = navigations[1]?.params.browserContextId;
  assert.equal(navigations.length, 2);
  assert.equal(typeof firstContextId, 'string');
  assert.equal(typeof secondContextId, 'string');
  assert.notEqual(firstContextId, secondContextId);
  assert.notEqual(firstContextId, 'thread-1');
  assert.notEqual(secondContextId, 'thread-2');
});

test('BrowserRS broadcasts an unscoped reconnect to every session', async (t) => {
  const generationListeners = new Set<(change: {
    connectionGeneration: number;
    targetGeneration: number;
    contextId?: string;
  }) => void>();
  const status: BrowserBridgeStatus = {
    listening: true,
    hostConnected: true,
    extensionConnected: true,
    debuggerAttached: true,
    targetAlive: true,
    connectionId: 'connection-1',
    extensionId: 'extension-1',
    activeTabId: 1,
    activeTabBinding: 'agent',
    userBoundOrigin: null,
    stateRevision: 1,
    capabilities: ['navigate'],
    socketPath: '/tmp/browser.sock',
    connectionGeneration: 1,
    targetGeneration: 1,
  };
  const bridge = {
    ...lease,
    beginNavigation() {
      return 1;
    },
    async sendCommand(command: string) {
      for (const listener of generationListeners) {
        listener({ connectionGeneration: 2, targetGeneration: 1 });
      }
      if (command === 'navigate') return { ok: true };
      return {
        title: 'Example',
        url: 'https://example.com/page',
        tree: '- text: "Readable page"',
        treeLength: 23,
        refCount: 0,
        source: 'accessibility',
      };
    },
    getStatus() {
      return status;
    },
    onRuntimeEvent() {
      return () => {};
    },
    onGenerationChanged(listener: (change: {
      connectionGeneration: number;
      targetGeneration: number;
      contextId?: string;
    }) => void) {
      generationListeners.add(listener);
      return () => generationListeners.delete(listener);
    },
  } as unknown as BrowserExtensionBridge;
  const runtime = new ChromeExtensionBrowserRS({ bridge });
  t.after(async () => await runtime.dispose());

  await assert.rejects(
    runtime.open(call('thread-1'), 'https://example.com/page'),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'runtime_disconnected');
      return true;
    },
  );
});
