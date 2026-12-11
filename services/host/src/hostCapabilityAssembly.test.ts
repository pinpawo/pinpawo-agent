import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostCapabilityAssembly } from './hostCapabilityAssembly';
import { FileSaver } from './fileSaver';
import type { HostRuntimeConfig } from './config/runtimeConfig';
import { loadStoredConfig } from './storage';

function buildTestConfig(root: string): HostRuntimeConfig {
  return {
    workdir: root,
    stateRoot: join(root, 'state'),
    sessionRoot: join(root, 'sessions'),
    checkpointPath: join(root, 'checkpoints.json'),
    tuiCheckpointPath: join(root, 'tui-checkpoints.json'),
    tuiSessionPath: join(root, 'tui-sessions.json'),
    petsDir: join(root, 'pets'),
  };
}

test('HostCapabilityAssembly refuses early ownership when another Host owns its checkpoint root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-caps-owner-'));
  const runtimeConfig = buildTestConfig(root);
  const existingHost = new FileSaver(runtimeConfig.checkpointPath);
  existingHost.acquireHostWriterLease('existing-host');
  const caps = new HostCapabilityAssembly({
    runtimeConfig,
    sourceId: 'second-host',
  });

  try {
    assert.throws(
      () => caps.acquireWriterLease(),
      /already owned by existing-host/,
    );
  } finally {
    existingHost.releaseHostWriterLease();
  }
});

test('HostCapabilityAssembly can omit the global Browser runtime for an independent Host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-caps-no-browser-'));
  const caps = new HostCapabilityAssembly({
    runtimeConfig: buildTestConfig(root),
    sourceId: 'studio-test',
    includeBrowser: false,
  });

  const builtIns = (caps as unknown as {
    hostBuiltInToolkits: readonly { name: string }[];
  }).hostBuiltInToolkits;
  assert.equal(builtIns.some(({ name }) => name === 'project-inspection'), true);
  assert.equal((caps as unknown as { browserToolkit?: unknown }).browserToolkit, undefined);
  assert.deepEqual(caps.getCapabilityCatalog().getSharedHostCapabilities().map(({ capability, enabled, restrictedToolkits }) => ({
    name: capability.name, enabled, restrictedToolkits,
  })), [{ name: 'browser', enabled: false, restrictedToolkits: ['browser'] }]);
});

test('HostCapabilityAssembly opt-in uses Browser with Shell and keeps the origin review', async () => {
  const disabled = loadStoredConfig().capabilities?.browser === false;
  for (const requested of [true, false]) {
    const root = await mkdtemp(join(tmpdir(), 'pinpawo-caps-browser-opt-in-'));
    const caps = new HostCapabilityAssembly({
      runtimeConfig: buildTestConfig(root),
      sourceId: 'studio-test',
      scopeSharedCapabilities: true,
      loadUserCapabilities: false,
    });
    const browserEnabled = requested && !disabled;
    const catalog = caps.getCapabilityCatalog();
    const load = catalog.load.bind(catalog);
    const stopBeforeRSStart = new Error('stop test before starting RS');
    catalog.load = async () => {
      await load();
      assert.equal(catalog.getSnapshot().capabilities.some(({ name }) => name === 'browser'), false);
      const snapshot = await catalog.createDirectorySnapshot({
        rootDir: join(root, 'pet'), sourceId: 'test',
        shared: { rootDir: join(root, 'shared'), names: requested ? ['browser'] : [] },
      });
      const capability = snapshot.capabilities.find(({ name }) => name === 'browser');
      const toolkit = (caps as unknown as {
        browserToolkit?: import('@pinpawo/pet-agent').AgentToolkit;
      }).browserToolkit;
      if (browserEnabled) {
        assert.deepEqual(capability?.uses, ['browser', 'artifacts', 'shell']);
        assert.equal(toolkit?.name, 'browser');
        const open = toolkit?.tools.find(({ tool }) => tool.name === 'browser_open');
        const context = {
          toolkitName: 'browser', toolName: 'browser_open', input: { url: 'https://example.test/test' },
        };
        const matcher = await open?.review?.authorization?.buildMatcher(context);
        assert.equal(matcher?.type, 'url_origin');
        assert.ok(await open?.review?.request(context));
      } else {
        assert.equal(capability, undefined);
        assert.equal(toolkit, undefined);
      }
      throw stopBeforeRSStart;
    };
    try {
      await assert.rejects(caps.init({ sharedCapabilityNames: requested ? ['browser'] : [] }), stopBeforeRSStart);
    } finally { await caps.shutdown(); }
  }
});

test('HostCapabilityAssembly rejects extension definitions omitted from the first init call', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-caps-init-sources-'));
  const caps = new HostCapabilityAssembly({
    runtimeConfig: buildTestConfig(root),
    sourceId: 'test',
  });
  let maintenanceStarted!: () => void;
  let failMaintenance!: () => void;
  const started = new Promise<void>((resolve) => { maintenanceStarted = resolve; });
  const maintenance = new Promise<void>((_resolve, reject) => {
    failMaintenance = () => { reject(new Error('stop test initialization')); };
  });
  caps.getCheckpointer().runHostStartupMaintenance = async () => {
    maintenanceStarted();
    await maintenance;
  };

  const firstInit = caps.init();
  await started;
  await assert.rejects(
    () => caps.init({
      toolkitSources: [{
        id: 'late-source',
        kind: 'plugin',
        definitions: [],
      }],
    }),
    /initialization already started without Toolkit source "late-source"/,
  );
  await assert.rejects(
    () => caps.init({ credentialSource: { environment: async () => ({}) } }),
    /different Pet credential source/,
  );
  failMaintenance();
  await assert.rejects(() => firstInit, /stop test initialization/);
});

test('Chat Host preserves the existing session checkpoint namespace', async () => {
  const { AgentHost } = await import('./runtime');
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-chat-checkpoint-'));
  const runtimeConfig = buildTestConfig(root);
  const existingWriter = new FileSaver(runtimeConfig.tuiCheckpointPath);
  const host = new AgentHost(runtimeConfig);
  existingWriter.acquireHostWriterLease('existing-chat');
  try {
    assert.throws(() => host.getCheckpointer().acquireHostWriterLease('new-chat'), /already owned by existing-chat/);
  } finally {
    existingWriter.releaseHostWriterLease();
  }
});

test('Office Host assembly omits tools and capability when explicitly disabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-office-disabled-'));
  const caps = new HostCapabilityAssembly({
    runtimeConfig: buildTestConfig(root), sourceId: 'office-test',
    includeOffice: false, includeBrowser: false, loadUserCapabilities: false,
  });
  const builtIns = (caps as unknown as {
    hostBuiltInToolkits: readonly { name: string; tools: readonly { tool: { name: string } }[] }[];
  }).hostBuiltInToolkits;
  assert.equal(builtIns.some(({ name }) => name === 'office'), false);
  assert.equal(builtIns.flatMap(({ tools }) => tools).some(({ tool }) => tool.name === 'office_cli'), false);
  await caps.getCapabilityCatalog().load();
  assert.equal(caps.getCapabilityCatalog().getSnapshot({ capabilities: { office: true } })
    .capabilities.some(({ name }) => name === 'office'), false);
});

test('Office Host opt-in assembles the real Toolkit and matching capability', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pinpawo-office-enabled-'));
  const caps = new HostCapabilityAssembly({
    runtimeConfig: buildTestConfig(root), sourceId: 'office-test',
    includeOffice: true, includeBrowser: false, loadUserCapabilities: false,
  });
  const builtIns = (caps as unknown as {
    hostBuiltInToolkits: readonly import('@pinpawo/pet-agent').AgentToolkit[];
  }).hostBuiltInToolkits;
  const office = builtIns.find(({ name }) => name === 'office');
  assert.ok(office);
  assert.deepEqual(office.tools.map(({ tool }) => tool.name), ['office_cli']);
  assert.equal(office.requires?.shell.contract, 'pinpawo.shell-rs');
  assert.ok(office.tools[0]?.review);
  await caps.getCapabilityCatalog().load();
  const capability = caps.getCapabilityCatalog().getSnapshot({ capabilities: { office: true } })
    .capabilities.find(({ name }) => name === 'office');
  assert.deepEqual(capability?.uses, ['office', 'artifacts']);
  assert.equal(caps.getCapabilityCatalog().getSnapshot({ capabilities: { office: false } })
    .capabilities.some(({ name }) => name === 'office'), false);
});
