import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Checkpoint } from '@langchain/langgraph-checkpoint';
import { Annotation, END, START, StateGraph, MemorySaver, interrupt } from '@langchain/langgraph';
import { FileSaver } from './fileSaver';

function createTempDir(t: TestContext) {
  const root = mkdtempSync(resolve(tmpdir(), 'pinpawo-file-saver-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function checkpoint(id: string, values: Record<string, unknown>): Checkpoint {
  return {
    v: 4,
    id,
    ts: new Date().toISOString(),
    channel_values: values,
    channel_versions: Object.fromEntries(Object.keys(values).map((key) => [key, id])),
    versions_seen: {},
  };
}

function countObjectFiles(root: string) {
  const objectsDir = join(root, 'checkpoints', 'threads', 'thread-1', 'objects');
  let count = 0;
  if (!existsSync(objectsDir)) return 0;
  for (const prefix of readdirSync(objectsDir)) {
    count += readdirSync(join(objectsDir, prefix)).length;
  }
  return count;
}

function readManifest(root: string, checkpointId: string) {
  const path = join(root, 'checkpoints', 'threads', 'thread-1', 'manifests', '__root__', `${checkpointId}.json`);
  return JSON.parse(readFileSync(path, 'utf-8')) as {
    channelValueRefs?: Record<string, { kind: 'object'; hash: string } | { kind: 'array'; itemHashes: string[] }>;
  };
}

function writeObject(root: string, value: unknown) {
  const bytes = Buffer.from(JSON.stringify(value), 'utf-8');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const dir = join(root, 'checkpoints', 'threads', 'thread-1', 'objects', hash.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, hash.slice(2)), bytes);
  return hash;
}

test('FileSaver writes content-addressed checkpoint layout and restores latest tuple', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);

  const config = { configurable: { thread_id: 'thread-1' } };
  const first = await saver.put(config, checkpoint('cp-1', {
    messages: [{ role: 'human', content: 'same channel value' }],
  }), { source: 'loop', step: 1, parents: {} });
  const cp1Messages = readManifest(root, 'cp-1').channelValueRefs?.messages;
  await saver.put(first, checkpoint('cp-2', {
    messages: [{ role: 'human', content: 'same channel value' }],
  }), { source: 'loop', step: 2, parents: {} });

  assert.equal(existsSync(join(root, 'checkpoints', 'threads', 'thread-1', 'objects')), true);
  assert.equal(readFileSync(join(root, 'checkpoints', 'threads', 'thread-1', 'refs', '__root__'), 'utf-8'), 'cp-2');
  const cp2Messages = readManifest(root, 'cp-2').channelValueRefs?.messages;
  assert.equal(cp1Messages?.kind, 'array');
  assert.equal(cp2Messages?.kind, 'array');
  assert.equal(cp1Messages?.kind === 'array' ? cp1Messages.itemHashes[0] : null, cp2Messages?.kind === 'array' ? cp2Messages.itemHashes[0] : null);
  assert.ok(countObjectFiles(root) < 6, 'shared channel value should avoid writing one object per full checkpoint');

  const restored = new FileSaver(filePath);
  const tuple = await restored.getTuple(config);
  assert.equal(tuple?.checkpoint.id, 'cp-2');
  assert.deepEqual(tuple?.checkpoint.channel_values.messages, [{ role: 'human', content: 'same channel value' }]);
  assert.equal(restored.loadedThreadCount, 1);
});

test('FileSaver stores message arrays as per-message objects and shares growing prefixes', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);

  const firstMessage = { role: 'human', content: 'same first message' };
  const config = { configurable: { thread_id: 'thread-1' } };
  const first = await saver.put(config, checkpoint('cp-1', {
    messages: [firstMessage],
  }), { source: 'loop', step: 1, parents: {} });
  const cp1Messages = readManifest(root, 'cp-1').channelValueRefs?.messages;
  await saver.put(first, checkpoint('cp-2', {
    messages: [firstMessage, { role: 'ai', content: 'new second message' }],
  }), { source: 'loop', step: 2, parents: {} });

  const cp2Messages = readManifest(root, 'cp-2').channelValueRefs?.messages;

  assert.equal(cp1Messages?.kind, 'array');
  assert.equal(cp2Messages?.kind, 'array');
  assert.deepEqual(cp1Messages?.kind === 'array' ? cp1Messages.itemHashes.length : null, 1);
  assert.deepEqual(cp2Messages?.kind === 'array' ? cp2Messages.itemHashes.length : null, 2);
  assert.equal(cp1Messages?.kind === 'array' ? cp1Messages.itemHashes[0] : null, cp2Messages?.kind === 'array' ? cp2Messages.itemHashes[0] : null);

  const restored = new FileSaver(filePath);
  const tuple = await restored.getTuple(config);
  assert.deepEqual(tuple?.checkpoint.channel_values.messages, [
    firstMessage,
    { role: 'ai', content: 'new second message' },
  ]);
});

test('FileSaver persists pending writes beside checkpoint manifests', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);

  const config = await saver.put({ configurable: { thread_id: 'thread-1' } }, checkpoint('cp-1', {
    messages: [],
  }), { source: 'loop', step: 1, parents: {} });
  await saver.putWrites(config, [['messages', { role: 'ai', content: 'pending' }]], 'task-1');

  assert.equal(existsSync(join(root, 'checkpoints', 'threads', 'thread-1', 'writes', '__root__', 'cp-1.json')), true);

  const restored = new FileSaver(filePath);
  const tuple = await restored.getTuple(config);
  assert.deepEqual(tuple?.pendingWrites, [['task-1', 'messages', { role: 'ai', content: 'pending' }]]);
});

test('FileSaver serializes concurrent putWrites for the same checkpoint', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);

  const config = await saver.put({ configurable: { thread_id: 'thread-1' } }, checkpoint('cp-1', {
    messages: [],
  }), { source: 'loop', step: 1, parents: {} });

  // LangGraph fans these out concurrently for sibling tasks on one checkpoint.
  await Promise.all([
    saver.putWrites(config, [['channel-a', { content: 'a' }]], 'task-a'),
    saver.putWrites(config, [['channel-b', { content: 'b' }]], 'task-b'),
  ]);

  const restored = new FileSaver(filePath);
  const tuple = await restored.getTuple(config);
  const channels = (tuple?.pendingWrites ?? []).map((write) => write[1]).sort();
  assert.deepEqual(channels, ['channel-a', 'channel-b']);
});

test('FileSaver serializes read-modify-write across independent saver instances', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const firstProcessView = new FileSaver(filePath);
  const config = await firstProcessView.put(
    { configurable: { thread_id: 'thread-1' } },
    checkpoint('cp-1', { messages: [] }),
    { source: 'loop', step: 1, parents: {} },
  );
  const secondProcessView = new FileSaver(filePath);

  await Promise.all([
    ...Array.from({ length: 20 }, (_, index) => firstProcessView.putWrites(
      config,
      [[`channel-a-${index}`, { index }]],
      `task-a-${index}`,
    )),
    ...Array.from({ length: 20 }, (_, index) => secondProcessView.putWrites(
      config,
      [[`channel-b-${index}`, { index }]],
      `task-b-${index}`,
    )),
  ]);

  const restored = new FileSaver(filePath);
  const tuple = await restored.getTuple(config);
  assert.equal(tuple?.pendingWrites?.length, 40);
  assert.equal(
    new Set((tuple?.pendingWrites ?? []).map(([taskId]) => taskId)).size,
    40,
  );
});

test('FileSaver recovers a writer lock left by a dead process', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const lockDir = join(root, 'checkpoints', '.writer-lock');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({
    pid: 2_147_483_647,
    token: 'dead-owner',
  }));

  const saver = new FileSaver(filePath);
  await assert.doesNotReject(() => saver.put(
    { configurable: { thread_id: 'thread-1' } },
    checkpoint('cp-1', { messages: [] }),
    { source: 'loop', step: 1, parents: {} },
  ));
  assert.equal(existsSync(lockDir), false);
});

test('FileSaver allows only one Host writer lease per checkpoint root', (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const firstHost = new FileSaver(filePath);
  const secondHost = new FileSaver(filePath);

  firstHost.acquireHostWriterLease('first-host');
  assert.throws(
    () => secondHost.acquireHostWriterLease('second-host'),
    /already owned by first-host/,
  );

  firstHost.releaseHostWriterLease();
  assert.doesNotThrow(() => secondHost.acquireHostWriterLease('second-host'));
  secondHost.releaseHostWriterLease();
  assert.equal(existsSync(join(root, 'checkpoints', '.host-writer.json')), false);
});

test('FileSaver safely recovers a Host writer lease left by a dead process', (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const checkpointRoot = join(root, 'checkpoints');
  mkdirSync(checkpointRoot, { recursive: true });
  writeFileSync(join(checkpointRoot, '.host-writer.json'), JSON.stringify({
    version: 1,
    pid: 2_147_483_647,
    token: 'dead-host-token',
    ownerId: 'dead-host',
    acquiredAt: new Date(0).toISOString(),
  }));

  const saver = new FileSaver(filePath);
  assert.doesNotThrow(() => saver.acquireHostWriterLease('replacement-host'));
  const owner = JSON.parse(
    readFileSync(join(checkpointRoot, '.host-writer.json'), 'utf-8'),
  ) as { ownerId: string; pid: number };
  assert.equal(owner.ownerId, 'replacement-host');
  assert.equal(owner.pid, process.pid);
  assert.equal(existsSync(join(checkpointRoot, '.host-writer-recovery')), false);
  saver.releaseHostWriterLease();
});

test('FileSaver recovers a writer recovery guard left by a dead process', (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const checkpointRoot = join(root, 'checkpoints');
  const recoveryRoot = join(checkpointRoot, '.host-writer-recovery');
  mkdirSync(recoveryRoot, { recursive: true });
  writeFileSync(join(recoveryRoot, 'owner.json'), JSON.stringify({
    version: 1,
    pid: 2_147_483_647,
    token: 'dead-recovery-token',
    previousToken: 'dead-host-token',
    acquiredAt: new Date(0).toISOString(),
  }));

  const saver = new FileSaver(filePath);
  assert.doesNotThrow(() => saver.acquireHostWriterLease('replacement-host'));
  assert.equal(existsSync(recoveryRoot), false);
  assert.equal(
    readdirSync(checkpointRoot).some((entry) => entry.startsWith('.host-writer-recovery.stale-')),
    false,
  );
  saver.releaseHostWriterLease();
});

test('FileSaver startup maintenance requires the Host lease and collects orphan objects', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const writer = new FileSaver(filePath);
  const config = { configurable: { thread_id: 'thread-1' } };

  for (let index = 0; index < 20; index += 1) {
    await writer.put(config, checkpoint('same-checkpoint', {
      messages: [{ role: 'human', content: `version-${index}` }],
    }), { source: 'loop', step: index, parents: {} });
  }

  const objectCountBeforeRestart = countObjectFiles(root);
  const host = new FileSaver(filePath);
  assert.equal(countObjectFiles(root), objectCountBeforeRestart);
  await assert.rejects(
    () => host.runHostStartupMaintenance(),
    /requires the Host writer lease/,
  );

  host.acquireHostWriterLease('test-host');
  await host.runHostStartupMaintenance();
  assert.equal(countObjectFiles(root), 3);
  assert.deepEqual(
    (await host.getTuple(config))?.checkpoint.channel_values.messages,
    [{ role: 'human', content: 'version-19' }],
  );
  host.releaseHostWriterLease();
});

test('FileSaver leaves legacy monolith and shard data untouched without restoring them', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const cp = checkpoint('cp-legacy', { messages: ['legacy'] });
  const metadata = { source: 'loop', step: 1, parents: {} };
  writeFileSync(filePath, JSON.stringify({
    storage: {
      'thread-legacy': {
        '': {
          'cp-legacy': [
            Buffer.from(JSON.stringify(cp), 'utf-8').toString('base64'),
            Buffer.from(JSON.stringify(metadata), 'utf-8').toString('base64'),
            undefined,
          ],
        },
      },
    },
    writes: {},
  }), 'utf-8');
  const shardPath = join(root, 'checkpoints.shard.json');
  writeFileSync(shardPath, JSON.stringify({
    threadId: 'thread-shard',
    bucket: 'shard',
    storage: {
      '': {
        'cp-shard': [
          Buffer.from(
            JSON.stringify(checkpoint('cp-shard', { messages: ['legacy shard'] })),
            'utf-8',
          ).toString('base64'),
          Buffer.from(JSON.stringify(metadata), 'utf-8').toString('base64'),
          undefined,
        ],
      },
    },
    writes: {},
  }), 'utf-8');

  const saver = new FileSaver(filePath);
  const tuple = await saver.getTuple({ configurable: { thread_id: 'thread-legacy' } });

  assert.equal(tuple, undefined);
  assert.equal(await saver.getTuple({ configurable: { thread_id: 'thread-shard' } }), undefined);
  assert.equal(existsSync(join(root, 'checkpoints')), false);
  assert.equal(existsSync(filePath), true);
  assert.equal(existsSync(shardPath), true);
});

test('FileSaver rejects content-addressed manifests without channelValueRefs', (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const cp = checkpoint('cp-old-cas', {});
  const metadata = { source: 'loop', step: 1, parents: {} };
  const shellHash = writeObject(root, cp);
  const metadataHash = writeObject(root, metadata);
  const messagesHash = writeObject(root, [{ role: 'human', content: 'old layout' }]);
  const manifestDir = join(root, 'checkpoints', 'threads', 'thread-1', 'manifests', '__root__');
  const refDir = join(root, 'checkpoints', 'threads', 'thread-1', 'refs');
  mkdirSync(manifestDir, { recursive: true });
  mkdirSync(refDir, { recursive: true });
  writeFileSync(join(manifestDir, 'cp-old-cas.json'), JSON.stringify({
    version: 1,
    threadId: 'thread-1',
    namespace: '',
    checkpointId: 'cp-old-cas',
    checkpointShellHash: shellHash,
    metadataHash,
    channelValueHashes: { messages: messagesHash },
  }), 'utf-8');
  writeFileSync(join(refDir, '__root__'), 'cp-old-cas', 'utf-8');

  assert.throws(
    () => new FileSaver(filePath),
    /checkpoint manifest uses an unsupported format/,
  );
  assert.equal(existsSync(join(root, 'checkpoints', 'threads', 'thread-1', 'objects', shellHash.slice(0, 2), shellHash.slice(2))), true);
  assert.equal(existsSync(join(root, 'checkpoints', 'threads', 'thread-1', 'objects', messagesHash.slice(0, 2), messagesHash.slice(2))), true);
});

test('FileSaver rejects checkpoints older than v4', async (t) => {
  const root = createTempDir(t);
  const saver = new FileSaver(join(root, 'checkpoints.json'));
  const oldCheckpoint = { ...checkpoint('cp-v3', { messages: [] }), v: 3 };

  await assert.rejects(
    () => saver.put(
      { configurable: { thread_id: 'thread-1' } },
      oldCheckpoint,
      { source: 'loop', step: 1, parents: {} },
    ),
    /FileSaver requires v4 or newer/,
  );
});

test('FileSaver rejects stored checkpoints older than v4', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const oldCheckpoint = { ...checkpoint('cp-v3', {}), v: 3 };
  const shellHash = writeObject(root, oldCheckpoint);
  const metadataHash = writeObject(root, { source: 'loop', step: 1, parents: {} });
  const manifestDir = join(root, 'checkpoints', 'threads', 'thread-1', 'manifests', '__root__');
  const refDir = join(root, 'checkpoints', 'threads', 'thread-1', 'refs');
  mkdirSync(manifestDir, { recursive: true });
  mkdirSync(refDir, { recursive: true });
  writeFileSync(join(manifestDir, 'cp-v3.json'), JSON.stringify({
    version: 1,
    threadId: 'thread-1',
    namespace: '',
    checkpointId: 'cp-v3',
    checkpointShellHash: shellHash,
    metadataHash,
    channelValueRefs: {},
  }), 'utf-8');
  writeFileSync(join(refDir, '__root__'), 'cp-v3', 'utf-8');

  const saver = new FileSaver(filePath);
  await assert.rejects(
    () => saver.getTuple({ configurable: { thread_id: 'thread-1' } }),
    /checkpoint cp-v3 uses unsupported version 3/,
  );
});

test('FileSaver keeps only the latest checkpoint and its writes per namespace on ordinary steps', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);
  const threadDir = join(root, 'checkpoints', 'threads', 'thread-1');

  const config = { configurable: { thread_id: 'thread-1' } };
  const first = await saver.put(config, checkpoint('cp-1', { messages: ['one'] }), {
    source: 'loop',
    step: 1,
    parents: {},
  });
  await saver.putWrites(first, [['messages', 'pending-one']], 'task-1');
  const subConfig = await saver.put(
    { configurable: { thread_id: 'thread-1', checkpoint_ns: 'sub' } },
    checkpoint('sub-1', { messages: ['sub'] }),
    { source: 'loop', step: 1, parents: {} },
  );
  const second = await saver.put(first, checkpoint('cp-2', { messages: ['two'] }), {
    source: 'loop',
    step: 2,
    parents: {},
  });
  await saver.putWrites(second, [['messages', 'pending-two']], 'task-2');

  assert.deepEqual(readdirSync(join(threadDir, 'manifests', '__root__')), ['cp-2.json']);
  assert.deepEqual(readdirSync(join(threadDir, 'writes', '__root__')), ['cp-2.json']);
  assert.deepEqual(readdirSync(join(threadDir, 'manifests', 'sub')), ['sub-1.json']);

  const restored = new FileSaver(filePath);
  const ids: string[] = [];
  for await (const tuple of restored.list(config)) {
    ids.push(tuple.checkpoint.id);
  }
  assert.deepEqual(ids, ['sub-1', 'cp-2']);
  const latest = await restored.getTuple(config);
  assert.equal(latest?.checkpoint.id, 'cp-2');
  assert.deepEqual(latest?.pendingWrites, [['task-2', 'messages', 'pending-two']]);
  assert.equal(latest?.parentConfig?.configurable?.checkpoint_id, 'cp-1');
  assert.equal(await restored.getTuple(latest!.parentConfig!), undefined);
  assert.equal((await restored.getTuple(subConfig))?.checkpoint.id, 'sub-1');

  restored.acquireHostWriterLease('test-host');
  await restored.runHostStartupMaintenance();
  restored.releaseHostWriterLease();
  const objects = new Set<string>();
  for (const prefix of readdirSync(join(root, 'checkpoints', 'threads', 'thread-1', 'objects'))) {
    for (const name of readdirSync(join(root, 'checkpoints', 'threads', 'thread-1', 'objects', prefix))) objects.add(`${prefix}${name}`);
  }
  const oneHash = createHash('sha256').update(JSON.stringify('one')).digest('hex');
  const pendingOneHash = createHash('sha256').update(JSON.stringify('pending-one')).digest('hex');
  assert.equal(objects.has(oneHash), false, 'GC reclaims values only the pruned checkpoint referenced');
  assert.equal(objects.has(pendingOneHash), false, 'GC reclaims writes of the pruned checkpoint');
});

test('FileSaver retains a single head per native copy and no extra heads for implicit updates', async (t) => {
  const saver = new FileSaver(join(createTempDir(t), 'checkpoints.json'));
  const config = { configurable: { thread_id: 'thread-1' } };
  const State = Annotation.Root({ value: Annotation<string>() });
  const graph = new StateGraph(State)
    .addNode('work', ({ value }) => ({ value: value + '!' }))
    .addEdge(START, 'work').addEdge('work', END).compile({ checkpointer: saver });

  await graph.invoke({ value: 'start' }, config);
  const initial = await graph.getState(config);
  await graph.getState(initial.config); // Reading by ID must not pin a future implicit update.
  await graph.bulkUpdateState(config, ['edit', 'edited'].map(value => ({
    updates: [{ values: { value }, asNode: 'work' }],
  })));
  const edited = await graph.getState(config);
  assert.equal(await saver.getTuple(initial.config), undefined);

  // LangGraph 1.5.1 emits a fork and an update in the same copy operation.
  const branch = await graph.updateState(edited.config, [[{ value: 'copy' }, START]], '__copy__');
  await graph.invoke(null, branch);
  assert.equal((await graph.getState(config)).values.value, 'copy!');
  await graph.updateState(config, { value: 'latest' }, 'work');
  const history = [];
  for await (const state of graph.getStateHistory(config)) history.push(state.values.value);
  assert.deepEqual(history, ['latest', 'edited']);
});

test('FileSaver keeps fork writes, prunes intermediate writes and reclaims their objects', async (t) => {
  const root = createTempDir(t);
  const path = join(root, 'checkpoints.json');
  const saver = new FileSaver(path);
  const config = { configurable: { thread_id: 'thread-1' } };
  const a = await saver.put(config, checkpoint('cp-1', { value: 'A' }), { source: 'loop', step: 1, parents: {} });
  await saver.putWrites(a, [['__interrupt__', [{ value: 'approve A' }]]], 'review');
  const start = await saver.put(config, checkpoint('cp-2', { value: 'start B' }), { source: 'fork', step: 2, parents: {} });
  await saver.putWrites(start, [['result', 'temporary']], 'task');
  const b = await saver.put(start, checkpoint('cp-3', { value: 'B' }), { source: 'loop', step: 3, parents: {} });
  await saver.putWrites(b, [['result', 'finished B']], 'task');
  await saver.put(a, checkpoint('cp-4', { value: 'C' }), { source: 'update', step: 2, parents: {} });
  await saver.putWrites(start, [['result', 'late']], 'task');

  const reopened = new FileSaver(path);
  reopened.acquireHostWriterLease('test-host');
  t.after(() => reopened.releaseHostWriterLease());
  await reopened.runHostStartupMaintenance();
  assert.equal((await reopened.getTuple(config))?.checkpoint.channel_values.value, 'C');
  assert.deepEqual((await reopened.getTuple(a))?.pendingWrites, [['review', '__interrupt__', [{ value: 'approve A' }]]]);
  assert.deepEqual((await reopened.getTuple(b))?.pendingWrites, [['task', 'result', 'finished B']]);
  assert.equal(await reopened.getTuple(start), undefined);
  const objects = snapshotObjectFiles(root);
  for (const value of ['start B', 'temporary', 'late']) {
    const hash = createHash('sha256').update(JSON.stringify(value)).digest('hex');
    assert.equal(objects.has(`${hash.slice(0, 2)}/${hash.slice(2)}`), false);
  }
  await reopened.deleteThread('thread-1');
  assert.equal(existsSync(join(root, 'checkpoints', 'threads', 'thread-1')), false);
});

test('FileSaver fails before advancing or sweeping if a retained manifest disappears', async (t) => {
  const root = createTempDir(t);
  const saver = new FileSaver(join(root, 'checkpoints.json'));
  const config = { configurable: { thread_id: 'thread-1' } };
  const a = await saver.put(config, checkpoint('cp-1', { value: 'original' }), { source: 'loop', step: 1, parents: {} });
  await saver.put(a, checkpoint('cp-2', { value: 'copy' }), { source: 'fork', step: 2, parents: {} });
  const thread = join(root, 'checkpoints', 'threads', 'thread-1');
  const dir = join(thread, 'manifests', '__root__');
  const ref = join(thread, 'refs', '__root__');
  const before = readFileSync(ref);
  const objects = snapshotObjectFiles(root);
  rmSync(join(dir, 'cp-1.json'));
  await assert.rejects(saver.put(config, checkpoint('cp-3', {}), { source: 'loop', step: 3, parents: {} }),
    /Missing checkpoint manifest/);
  assert.deepEqual(readFileSync(ref), before);
  saver.acquireHostWriterLease('test-host');
  t.after(() => saver.releaseHostWriterLease());
  await assert.rejects(saver.runHostStartupMaintenance(), /Missing checkpoint manifest/);
  rmSync(dir, { recursive: true });
  await assert.rejects(saver.collectThreadGarbage('thread-1'), /Missing checkpoint manifest/);
  assert.deepEqual(snapshotObjectFiles(root), objects);
});

test('FileSaver keeps pending writes of a newer checkpoint that is not yet published', async (t) => {
  const root = createTempDir(t);
  const saver = new FileSaver(join(root, 'checkpoints.json'));
  const config = { configurable: { thread_id: 'thread-1' } };

  // Async durability queues puts behind each other but not putWrites, so a
  // newer checkpoint's writes can land before an older checkpoint publishes.
  const first = await saver.put(config, checkpoint('cp-1', { messages: ['one'] }), { source: 'loop', step: 1, parents: {} });
  const thirdConfig = { configurable: { thread_id: 'thread-1', checkpoint_ns: '', checkpoint_id: 'cp-3' } };
  await saver.putWrites(thirdConfig, [['__interrupt__', [{ value: 'approve' }]]], 'task-3');
  const second = await saver.put(first, checkpoint('cp-2', { messages: ['two'] }), { source: 'loop', step: 2, parents: {} });
  await saver.put(second, checkpoint('cp-3', { messages: ['three'] }), { source: 'loop', step: 3, parents: {} });

  const latest = await saver.getTuple(config);
  assert.equal(latest?.checkpoint.id, 'cp-3');
  assert.deepEqual(latest?.pendingWrites, [['task-3', '__interrupt__', [{ value: 'approve' }]]]);
  assert.deepEqual(
    readdirSync(join(root, 'checkpoints', 'threads', 'thread-1', 'manifests', '__root__')),
    ['cp-3.json'],
  );
});

test('FileSaver keeps a LangGraph interrupt when an earlier put publishes late', async (t) => {
  const root = createTempDir(t);
  const saver = new FileSaver(join(root, 'checkpoints.json'));
  const put = saver.put.bind(saver);
  let delayed = false;
  saver.put = async (...args) => {
    if (!delayed) {
      delayed = true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return put(...args);
  };

  const State = Annotation.Root({ value: Annotation<string> });
  const graph = new StateGraph(State)
    .addNode('ask', (state) => ({ value: `${state.value}:${String(interrupt('approve'))}` }))
    .addEdge(START, 'ask')
    .addEdge('ask', END)
    .compile({ checkpointer: saver });
  const config = { configurable: { thread_id: 'graph-thread' } };

  await graph.invoke({ value: 'start' }, config);
  const state = await graph.getState(config);
  assert.deepEqual(state.tasks.flatMap((task) => task.interrupts.map((item) => item.value)), ['approve']);

  const restored = new StateGraph(State)
    .addNode('ask', (state) => ({ value: `${state.value}:${String(interrupt('approve'))}` }))
    .addEdge(START, 'ask')
    .addEdge('ask', END)
    .compile({ checkpointer: new FileSaver(join(root, 'checkpoints.json')) });
  const restoredState = await restored.getState(config);
  assert.deepEqual(restoredState.tasks.flatMap((task) => task.interrupts.map((item) => item.value)), ['approve']);
});

test('FileSaver startup maintenance prunes history written before latest-only retention', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);
  const threadDir = join(root, 'checkpoints', 'threads', 'thread-1');
  const config = { configurable: { thread_id: 'thread-1' } };
  const first = await saver.put(config, checkpoint('cp-1', { messages: ['one'] }), {
    source: 'loop',
    step: 1,
    parents: {},
  });
  const cp1Manifest = readFileSync(join(threadDir, 'manifests', '__root__', 'cp-1.json'));
  await saver.put(first, checkpoint('cp-2', { messages: ['two'] }), { source: 'loop', step: 2, parents: {} });
  // Simulate a pre-retention store: the old manifest and its objects are still there.
  writeFileSync(join(threadDir, 'manifests', '__root__', 'cp-1.json'), cp1Manifest);
  writeObject(root, 'one');
  writeFileSync(join(threadDir, 'refs', '.__root__.123.tmp'), 'cp-1');

  const host = new FileSaver(filePath);
  host.acquireHostWriterLease('test-host');
  await host.runHostStartupMaintenance();
  host.releaseHostWriterLease();

  assert.deepEqual(readdirSync(join(threadDir, 'manifests', '__root__')), ['cp-2.json']);
  assert.deepEqual((await host.getTuple(config))?.checkpoint.channel_values.messages, ['two']);
});

test('FileSaver deleteThread removes manifests and garbage collects unreachable objects', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);

  await saver.put({ configurable: { thread_id: 'thread-1' } }, checkpoint('cp-1', {
    messages: [{ role: 'human', content: 'delete me' }],
  }), { source: 'loop', step: 1, parents: {} });

  assert.ok(countObjectFiles(root) > 0);
  await saver.deleteThread('thread-1');

  assert.equal(existsSync(join(root, 'checkpoints', 'threads', 'thread-1')), false);
  assert.equal(countObjectFiles(root), 0);
  assert.equal(await saver.getTuple({ configurable: { thread_id: 'thread-1' } }), undefined);
});

test('FileSaver keeps each thread self-contained so deleting one leaves the others intact', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);

  const sharedMessage = { role: 'human', content: 'same text in two threads' };
  await saver.put({ configurable: { thread_id: 'thread-1' } }, checkpoint('cp-1', {
    messages: [sharedMessage],
  }), { source: 'loop', step: 1, parents: {} });
  await saver.put({ configurable: { thread_id: 'thread-2' } }, checkpoint('cp-2', {
    messages: [sharedMessage],
  }), { source: 'loop', step: 1, parents: {} });

  assert.equal(existsSync(join(root, 'checkpoints', 'objects')), false, 'there is no store-wide object pool');
  await saver.deleteThread('thread-1');

  assert.deepEqual(readdirSync(join(root, 'checkpoints', 'threads')), ['thread-2']);
  const restored = new FileSaver(filePath);
  assert.deepEqual(
    (await restored.getTuple({ configurable: { thread_id: 'thread-2' } }))?.checkpoint.channel_values.messages,
    [sharedMessage],
  );
});

test('FileSaver isolates checkpoint namespaces and encodes path segments', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);

  const rootConfig = await saver.put({
    configurable: { thread_id: 'thread/with/slash' },
  }, checkpoint('cp-root', {
    messages: ['root namespace'],
  }), { source: 'loop', step: 1, parents: {} });
  const childConfig = await saver.put({
    configurable: { thread_id: 'thread/with/slash', checkpoint_ns: 'child/ns' },
  }, checkpoint('cp-child', {
    messages: ['child namespace'],
  }), { source: 'loop', step: 1, parents: {} });

  assert.equal(rootConfig.configurable?.checkpoint_ns, '');
  assert.equal(childConfig.configurable?.checkpoint_ns, 'child/ns');
  assert.equal(existsSync(join(root, 'checkpoints', 'threads', 'thread%2Fwith%2Fslash', 'refs', '__root__')), true);
  assert.equal(existsSync(join(root, 'checkpoints', 'threads', 'thread%2Fwith%2Fslash', 'refs', 'child%2Fns')), true);

  const restored = new FileSaver(filePath);

  assert.deepEqual(
    (await restored.getTuple({ configurable: { thread_id: 'thread/with/slash' } }))?.checkpoint.channel_values.messages,
    ['root namespace'],
  );
  assert.deepEqual(
    (await restored.getTuple({ configurable: { thread_id: 'thread/with/slash', checkpoint_ns: 'child/ns' } }))?.checkpoint.channel_values.messages,
    ['child namespace'],
  );
});

test('FileSaver bounds long checkpoint path segments without losing logical identifiers', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);
  const threadId = `petbot:tui:pet:wiki:${'thread-segment:'.repeat(16)}`;
  const namespace = [
    'capability:00000000-0000-0000-0000-000000000001',
    'tools:00000000-0000-0000-0000-000000000002',
    'capability:00000000-0000-0000-0000-000000000003',
    'tools:00000000-0000-0000-0000-000000000004',
    'entryAnswer:00000000-0000-0000-0000-000000000005',
  ].join('|');

  await saver.put({
    configurable: { thread_id: threadId, checkpoint_ns: namespace },
  }, checkpoint('cp-long', {
    messages: ['long logical identifiers'],
  }), { source: 'loop', step: 1, parents: {} });

  const threadSegments = readdirSync(join(root, 'checkpoints', 'threads'));
  assert.equal(threadSegments.length, 1);
  assert.ok(threadSegments[0]!.length <= 190);
  const refSegments = readdirSync(join(
    root,
    'checkpoints',
    'threads',
    threadSegments[0]!,
    'refs',
  ));
  assert.equal(refSegments.length, 1);
  assert.ok(refSegments[0]!.length <= 190);

  const restored = new FileSaver(filePath);
  assert.deepEqual(
    (await restored.getTuple({
      configurable: { thread_id: threadId, checkpoint_ns: namespace },
    }))?.checkpoint.channel_values.messages,
    ['long logical identifiers'],
  );
  const listed = [];
  for await (const tuple of restored.list({
    configurable: { thread_id: threadId, checkpoint_ns: namespace },
  })) {
    listed.push(tuple.config.configurable);
  }
  assert.deepEqual(listed, [{
    thread_id: threadId,
    checkpoint_ns: namespace,
    checkpoint_id: 'cp-long',
  }]);
});

function snapshotObjectFiles(root: string) {
  const objectsDir = join(root, 'checkpoints', 'threads', 'thread-1', 'objects');
  const files = new Map<string, string>();
  for (const prefix of readdirSync(objectsDir)) {
    for (const fileName of readdirSync(join(objectsDir, prefix))) {
      files.set(`${prefix}/${fileName}`, readFileSync(join(objectsDir, prefix, fileName)).toString('hex'));
    }
  }
  return files;
}

/** Make readdirSync fail with `code` for one directory only, for the rest of the test. */
function injectReadDirFailure(t: TestContext, targetDir: string, code: string) {
  const original = fs.readdirSync;
  const target = resolve(targetDir);
  const failing = ((path: Parameters<typeof fs.readdirSync>[0], ...rest: unknown[]) => {
    if (typeof path === 'string' && resolve(path) === target) {
      throw Object.assign(new Error(`${code}: injected readdir failure, '${path}'`), { code });
    }
    return (original as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readdirSync;
  fs.readdirSync = failing;
  syncBuiltinESMExports();
  const restore = () => {
    if (fs.readdirSync !== failing) return;
    fs.readdirSync = original;
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

async function seedStoreWithPendingWrite(t: TestContext) {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);
  const config = await saver.put({ configurable: { thread_id: 'thread-1' } }, checkpoint('cp-1', {
    messages: [{ role: 'human', content: 'keep me' }],
  }), { source: 'loop', step: 1, parents: {} });
  await saver.putWrites(config, [['messages', { role: 'ai', content: 'pending' }]], 'task-1');
  return { root, filePath, config };
}

async function assertStoreIntact(root: string, filePath: string, config: RunnableConfigLike, before: Map<string, string>) {
  assert.deepEqual(snapshotObjectFiles(root), before);
  const tuple = await new FileSaver(filePath).getTuple(config);
  assert.deepEqual(tuple?.checkpoint.channel_values.messages, [{ role: 'human', content: 'keep me' }]);
  assert.deepEqual(tuple?.pendingWrites, [['task-1', 'messages', { role: 'ai', content: 'pending' }]]);
}

type RunnableConfigLike = Parameters<FileSaver['getTuple']>[0];

test('FileSaver startup GC fails without deleting when a store directory cannot be read', async (t) => {
  const threadDir = ['checkpoints', 'threads', 'thread-1'];
  const layers: Record<string, string[]> = {
    threads: ['checkpoints', 'threads'],
    manifests: [...threadDir, 'manifests'],
    'manifest namespace': [...threadDir, 'manifests', '__root__'],
    writes: [...threadDir, 'writes'],
    'writes namespace': [...threadDir, 'writes', '__root__'],
  };
  for (const [layer, segments] of Object.entries(layers)) {
    for (const code of ['EACCES', 'EIO']) {
      await t.test(`${code} at ${layer}`, async (st) => {
        const { root, filePath, config } = await seedStoreWithPendingWrite(st);
        writeObject(root, { orphan: true });
        const before = snapshotObjectFiles(root);
        const host = new FileSaver(filePath);
        host.acquireHostWriterLease('test-host');
        st.after(() => host.releaseHostWriterLease());

        const restore = injectReadDirFailure(st, join(root, ...segments), code);
        await assert.rejects(() => host.runHostStartupMaintenance(), /checkpoint GC could not read directory/);
        restore();

        await assertStoreIntact(root, filePath, config, before);
      });
    }
  }
});

test('FileSaver readers suspended in deserialization survive a newer checkpoint and thread GC', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const writer = new FileSaver(filePath);
  const reader = new FileSaver(filePath);
  const config = { configurable: { thread_id: 'thread-1', checkpoint_ns: '' } };
  const first = await writer.put(config, checkpoint('cp-1', { messages: ['one'] }), { source: 'loop', step: 1, parents: {} });
  await writer.putWrites(first, Array.from({ length: 200 }, (_, index) => [`channel-${index}`, `pending-${index}`]), 'task');

  const reading = reader.getTuple(config);
  const listing = (async () => {
    const tuples = [];
    for await (const tuple of reader.list(config)) tuples.push(tuple);
    return tuples;
  })();
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
  await writer.put(first, checkpoint('cp-2', { messages: ['two'] }), { source: 'loop', step: 2, parents: {} });
  await writer.collectThreadGarbage('thread-1');

  const tuple = await reading;
  assert.equal(tuple?.checkpoint.id, 'cp-1');
  assert.equal(tuple?.pendingWrites?.length, 200);
  const listed = await listing;
  assert.ok(listed.every((item) => item.checkpoint.id === 'cp-1' || item.checkpoint.id === 'cp-2'));
});

test('FileSaver collectThreadGarbage reclaims objects of pruned checkpoints in that thread only', async (t) => {
  const root = createTempDir(t);
  const saver = new FileSaver(join(root, 'checkpoints.json'));
  const config = { configurable: { thread_id: 'thread-1' } };
  let previous = await saver.put(config, checkpoint('cp-0', { messages: ['first'] }), { source: 'loop', step: 0, parents: {} });
  for (let index = 1; index <= 5; index += 1) {
    previous = await saver.put(previous, checkpoint(`cp-${index}`, { packet: { messages: ['first', `step-${index}`] } }), {
      source: 'loop',
      step: index,
      parents: {},
    });
  }
  await saver.put({ configurable: { thread_id: 'thread-2' } }, checkpoint('cp-0', { messages: ['other'] }), {
    source: 'loop',
    step: 0,
    parents: {},
  });
  const otherBefore = readdirSync(join(root, 'checkpoints', 'threads', 'thread-2', 'objects'), { recursive: true });
  const beforeCollect = countObjectFiles(root);

  await saver.collectThreadGarbage('thread-1');

  assert.ok(countObjectFiles(root) < beforeCollect);
  assert.equal(countObjectFiles(root), 3, 'shell, metadata and the latest packet remain');
  assert.deepEqual(readdirSync(join(root, 'checkpoints', 'threads', 'thread-2', 'objects'), { recursive: true }), otherBefore);
  assert.deepEqual((await saver.getTuple(config))?.checkpoint.channel_values, { packet: { messages: ['first', 'step-5'] } });
});

test('FileSaver GC does not remove an object prefix it cannot list', async (t) => {
  const { root, filePath, config } = await seedStoreWithPendingWrite(t);
  const orphanHash = writeObject(root, { orphan: true });
  const before = snapshotObjectFiles(root);
  const host = new FileSaver(filePath);
  host.acquireHostWriterLease('test-host');
  t.after(() => host.releaseHostWriterLease());

  const restore = injectReadDirFailure(t, join(root, 'checkpoints', 'threads', 'thread-1', 'objects', orphanHash.slice(0, 2)), 'EACCES');
  await assert.rejects(() => host.runHostStartupMaintenance(), /checkpoint GC could not read directory/);
  restore();

  assert.equal(snapshotObjectFiles(root).get(`${orphanHash.slice(0, 2)}/${orphanHash.slice(2)}`), before.get(`${orphanHash.slice(0, 2)}/${orphanHash.slice(2)}`));
  await host.runHostStartupMaintenance();
  assert.equal(existsSync(join(root, 'checkpoints', 'threads', 'thread-1', 'objects', orphanHash.slice(0, 2), orphanHash.slice(2))), false);
  const tuple = await new FileSaver(filePath).getTuple(config);
  assert.deepEqual(tuple?.checkpoint.channel_values.messages, [{ role: 'human', content: 'keep me' }]);
});

test('FileSaver GC fails without deleting when a manifest is invalid', async (t) => {
  for (const kind of ['manifests', 'writes']) {
    await t.test(kind, async (st) => {
      const { root, filePath } = await seedStoreWithPendingWrite(st);
      writeObject(root, { orphan: true });
      const before = snapshotObjectFiles(root);
      const host = new FileSaver(filePath);
      host.acquireHostWriterLease('test-host');
      st.after(() => host.releaseHostWriterLease());

      writeFileSync(join(root, 'checkpoints', 'threads', 'thread-1', kind, '__root__', 'cp-1.json'), '{not json');
      await assert.rejects(() => host.runHostStartupMaintenance(), /manifest is unreadable/);
      assert.deepEqual(snapshotObjectFiles(root), before);
    });
  }
});

test('FileSaver startup GC handles a fresh root and ignores stray files in store directories', async (t) => {
  const fresh = new FileSaver(join(createTempDir(t), 'checkpoints.json'));
  fresh.acquireHostWriterLease('test-host');
  t.after(() => fresh.releaseHostWriterLease());
  await fresh.runHostStartupMaintenance();

  const { root, filePath, config } = await seedStoreWithPendingWrite(t);
  const orphanHash = writeObject(root, { orphan: true });
  writeFileSync(join(root, 'checkpoints', 'threads', '.DS_Store'), '');
  writeFileSync(join(root, 'checkpoints', 'threads', 'thread-1', 'objects', '.DS_Store'), '');
  writeFileSync(join(root, 'checkpoints', 'threads', 'thread-1', 'manifests', '.DS_Store'), '');
  writeFileSync(join(root, 'checkpoints', 'threads', 'thread-1', 'writes', '.DS_Store'), '');
  const host = new FileSaver(filePath);
  host.acquireHostWriterLease('test-host');
  t.after(() => host.releaseHostWriterLease());

  await host.runHostStartupMaintenance();

  assert.equal(existsSync(join(root, 'checkpoints', 'threads', 'thread-1', 'objects', orphanHash.slice(0, 2), orphanHash.slice(2))), false);
  const tuple = await new FileSaver(filePath).getTuple(config);
  assert.deepEqual(tuple?.checkpoint.channel_values.messages, [{ role: 'human', content: 'keep me' }]);
  assert.deepEqual(tuple?.pendingWrites, [['task-1', 'messages', { role: 'ai', content: 'pending' }]]);
});

test('FileSaver persists task paths and sorts getTuple/list by the official writes key', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);
  const config = await saver.put({ configurable: { thread_id: 'thread-1' } },
    checkpoint('cp-1', {}), { source: 'loop', step: 1, parents: {} });
  const numericWrites = Array.from({ length: 12 }, (_, idx) => ['items', idx] as [string, unknown]);
  await Promise.all([
    saver.putWrites(config, numericWrites, 'task-a', 'z'),
    saver.putWrites(config, [['items', 'early-path']], 'task-z', 'a'),
    saver.putWrites(config, [['items', 'astral']], 'astral', '\u{10000}'),
    saver.putWrites(config, [['items', 'BMP']], 'BMP', '\uE000'),
    saver.putWrites(config, [['items', 'input']], 'input'),
  ]);
  const expected = [
    ['input', 'items', 'input'],
    ['task-z', 'items', 'early-path'],
    ...numericWrites.map(([, value]) => ['task-a', 'items', value]),
    ['BMP', 'items', 'BMP'],
    ['astral', 'items', 'astral'],
  ];
  const restored = new FileSaver(filePath);
  assert.deepEqual((await restored.getTuple(config))?.pendingWrites, expected);
  const tuples = [];
  for await (const tuple of restored.list(config)) tuples.push(tuple);
  assert.deepEqual(tuples[0]?.pendingWrites, expected);
});

test('FileSaver reads pathless legacy writes and preserves their indices when appending', async (t) => {
  const root = createTempDir(t);
  const filePath = join(root, 'checkpoints.json');
  const saver = new FileSaver(filePath);
  const config = await saver.put({ configurable: { thread_id: 'thread-1' } },
    checkpoint('cp-1', {}), { source: 'loop', step: 1, parents: {} });
  await saver.putWrites(config, Array.from({ length: 12 }, (_, idx) => ['items', idx]), 'legacy,task');
  const writesPath = join(root, 'checkpoints', 'threads', 'thread-1', 'writes', '__root__', 'cp-1.json');
  const manifest = JSON.parse(readFileSync(writesPath, 'utf8'));
  for (const record of Object.values(manifest.writes) as Array<Record<string, unknown>>) {
    delete record.taskPath;
    delete record.writeIndex;
  }
  // Legacy insertion order must not be mistaken for numeric index order.
  manifest.writes = Object.fromEntries(Object.entries(manifest.writes).reverse());
  writeFileSync(writesPath, JSON.stringify(manifest));
  const legacyBytes = readFileSync(writesPath, 'utf8');
  const restored = new FileSaver(filePath);
  const expected = Array.from({ length: 12 }, (_, idx) => ['legacy,task', 'items', idx]);
  assert.deepEqual((await restored.getTuple(config))?.pendingWrites, expected);
  assert.equal(readFileSync(writesPath, 'utf8'), legacyBytes, 'reading does not rewrite legacy data');
  await restored.putWrites(config, [['items', 'new']], 'new-task', 'new-path');
  assert.deepEqual((await new FileSaver(filePath).getTuple(config))?.pendingWrites,
    [...expected, ['new-task', 'items', 'new']]);
});


test('FileSaver rejects replay-dependent Delta checkpoints without replacing the last valid state', async (t) => {
  const root = createTempDir(t);
  const saver = new FileSaver(join(root, 'checkpoints.json'));
  const config = await saver.put({ configurable: { thread_id: 'thread-1' } },
    checkpoint('cp-1', { items: ['preserved'] }), { source: 'loop', step: 1, parents: {} });
  const deltaCheckpoint = checkpoint('cp-2', {});
  deltaCheckpoint.channel_versions.items = 2;
  await assert.rejects(saver.put(config, deltaCheckpoint, {
    source: 'loop', step: 2, parents: {}, counters_since_delta_snapshot: { items: [1, 1] },
  }), /latest-only retention cannot persist DeltaChannel/);
  assert.equal((await saver.getTuple({ configurable: { thread_id: 'thread-1' } }))?.checkpoint.id, 'cp-1');
  assert.deepEqual((await saver.getTuple(config))?.checkpoint.channel_values.items, ['preserved']);
});


test('FileSaver propagates unreadable pending writes and never replaces them', async (t) => {
  const root = createTempDir(t);
  const path = join(root, 'checkpoints.json');
  const saver = new FileSaver(path);
  const config = await saver.put({ configurable: { thread_id: 'thread-1' } },
    checkpoint('cp-1', {}), { source: 'loop', step: 1, parents: {} });
  await saver.putWrites(config, [['items', 'first']], 'task-a', 'a');
  const writesPath = join(root, 'checkpoints', 'threads', 'thread-1', 'writes', '__root__', 'cp-1.json');
  const valid = readFileSync(writesPath, 'utf8');
  for (const damaged of ['{damaged', '{}', JSON.stringify({ version: 1, writes: {} })]) {
    writeFileSync(writesPath, damaged);
    await assert.rejects(saver.getTuple(config), /checkpoint writes manifest is unreadable/);
    await assert.rejects(saver.putWrites(config, [['items', 'second']], 'task-b', 'b'),
      /checkpoint writes manifest is unreadable/);
    await assert.rejects(saver.collectThreadGarbage('thread-1'), /checkpoint writes manifest is unreadable/);
    assert.equal(readFileSync(writesPath, 'utf8'), damaged);
  }
  writeFileSync(writesPath, valid);
  await saver.putWrites(config, [['items', 'second']], 'task-b', 'b');
  assert.deepEqual((await new FileSaver(path).getTuple(config))?.pendingWrites,
    [['task-a', 'items', 'first'], ['task-b', 'items', 'second']]);
});


test('FileSaver matches official special-write ordering and overwrite semantics after restart', async (t) => {
  const root = createTempDir(t);
  const path = join(root, 'checkpoints.json');
  const file = new FileSaver(path);
  const memory = new MemorySaver();
  const initial = { configurable: { thread_id: 'thread-1' } };
  const cp = checkpoint('cp-1', {});
  const metadata = { source: 'loop' as const, step: 1, parents: {} };
  const fileConfig = await file.put(initial, cp, metadata);
  const memoryConfig = await memory.put(initial, cp, metadata);
  for (const [saver, config] of [[file, fileConfig], [memory, memoryConfig]] as const) {
    await saver.putWrites(config, [
      ['ordinary', 'initial'], ['__error__', 'old-error'],
      ['__interrupt__', 'old-interrupt'], ['__resume__', 'old-resume'],
    ], 'task', 'path');
    await saver.putWrites(config, [
      ['ordinary', 'replacement'], ['__error__', 'new-error'],
      ['__interrupt__', 'new-interrupt'], ['__resume__', 'new-resume'],
    ], 'task', 'path');
  }
  const actual = (await new FileSaver(path).getTuple(fileConfig))?.pendingWrites;
  assert.deepEqual(actual, (await memory.getTuple(memoryConfig))?.pendingWrites);
  assert.deepEqual(actual, [
    ['task', '__resume__', 'new-resume'], ['task', '__interrupt__', 'new-interrupt'],
    ['task', '__error__', 'new-error'], ['task', 'ordinary', 'initial'],
  ]);
});

for (const damage of ['invalid', 'missing', 'mismatch'] as const) {
  test(`FileSaver fails closed on ${damage} pending-write object references`, async (t) => {
    const root = createTempDir(t);
    const path = join(root, 'checkpoints.json');
    const saver = new FileSaver(path);
    const config = await saver.put({ configurable: { thread_id: 'thread-1' } },
      checkpoint('cp-1', {}), { source: 'loop', step: 1, parents: {} });
    await saver.putWrites(config, [['items', 'recoverable']], 'task-a', 'a');
    const thread = join(root, 'checkpoints', 'threads', 'thread-1');
    const writesPath = join(thread, 'writes', '__root__', 'cp-1.json');
    const original = readFileSync(writesPath, 'utf8');
    const manifest = JSON.parse(original);
    const record = Object.values(manifest.writes)[0] as { valueHash: string };
    const oldHash = record.valueHash;
    const oldPath = join(thread, 'objects', oldHash.slice(0, 2), oldHash.slice(2));
    const oldBytes = readFileSync(oldPath);
    if (damage === 'invalid') record.valueHash = 'bad';
    else if (damage === 'missing') record.valueHash = 'f'.repeat(64);
    else writeFileSync(oldPath, 'corrupt');
    writeFileSync(writesPath, JSON.stringify(manifest));
    const damagedManifest = readFileSync(writesPath, 'utf8');
    const damagedObject = readFileSync(oldPath);
    const before = snapshotObjectFiles(root);
    const checkpointManifest = readFileSync(join(thread, 'manifests', '__root__', 'cp-1.json'));
    const latestRef = readFileSync(join(thread, 'refs', '__root__'));
    await assert.rejects(saver.getTuple(config));
    await assert.rejects(saver.putWrites(config, [['items', 'new']], 'task-b', 'b'));
    await assert.rejects(saver.collectThreadGarbage('thread-1'));
    assert.equal(readFileSync(writesPath, 'utf8'), damagedManifest);
    assert.deepEqual(readFileSync(oldPath), damagedObject);
    assert.deepEqual(snapshotObjectFiles(root), before);
    assert.deepEqual(readFileSync(join(thread, 'manifests', '__root__', 'cp-1.json')), checkpointManifest);
    assert.deepEqual(readFileSync(join(thread, 'refs', '__root__')), latestRef);
    if (damage === 'mismatch') writeFileSync(oldPath, oldBytes);
    writeFileSync(writesPath, original);
    assert.deepEqual((await new FileSaver(path).getTuple(config))?.pendingWrites,
      [['task-a', 'items', 'recoverable']]);
  });
}

test('checkpoint advance and startup maintenance preserve invalid older writes before pruning', async (t) => {
  const root = createTempDir(t);
  const path = join(root, 'checkpoints.json');
  const saver = new FileSaver(path);
  const config = await saver.put({ configurable: { thread_id: 'thread-1' } },
    checkpoint('cp-1', { items: ['saved'] }), { source: 'loop', step: 1, parents: {} });
  await saver.putWrites(config, [['items', 'pending']], 'task-a', 'a');
  saver.acquireHostWriterLease('prune-test');
  t.after(() => saver.releaseHostWriterLease());
  const thread = join(root, 'checkpoints', 'threads', 'thread-1');
  const writesPath = join(thread, 'writes', '__root__', 'cp-1.json');
  const refPath = join(thread, 'refs', '__root__');
  const oldWrites = readFileSync(writesPath, 'utf8');
  const oldRef = readFileSync(refPath, 'utf8');
  const before = snapshotObjectFiles(root);
  writeFileSync(writesPath, JSON.stringify({ checkpointId: 'cp-1' }));
  const damaged = readFileSync(writesPath, 'utf8');
  await assert.rejects(saver.put(config, checkpoint('cp-2', { items: ['new'] }),
    { source: 'loop', step: 2, parents: {} }), /checkpoint writes manifest is unreadable/);
  await assert.rejects(saver.runHostStartupMaintenance(), /checkpoint writes manifest is unreadable/);
  assert.equal(readFileSync(refPath, 'utf8'), oldRef);
  assert.equal(readFileSync(writesPath, 'utf8'), damaged);
  assert.equal(existsSync(join(thread, 'manifests', '__root__', 'cp-2.json')), false);
  assert.deepEqual(snapshotObjectFiles(root), before);
  writeFileSync(writesPath, oldWrites);
  await saver.put(config, checkpoint('cp-2', { items: ['new'] }), { source: 'loop', step: 2, parents: {} });
  await saver.runHostStartupMaintenance();
  assert.equal((await saver.getTuple({ configurable: { thread_id: 'thread-1' } }))?.checkpoint.id, 'cp-2');
});

test('checkpoint maintenance rejects a well-formed manifest stored at the wrong identity', async (t) => {
  const root = createTempDir(t);
  const path = join(root, 'checkpoints.json');
  const saver = new FileSaver(path);
  const config = await saver.put({ configurable: { thread_id: 'thread-1' } },
    checkpoint('cp-1', {}), { source: 'loop', step: 1, parents: {} });
  await saver.putWrites(config, [['items', 'pending']], 'task', 'path');
  const writesPath = join(root, 'checkpoints', 'threads', 'thread-1', 'writes', '__root__', 'cp-1.json');
  const original = readFileSync(writesPath, 'utf8');
  const manifest = JSON.parse(original);
  manifest.checkpointId = 'cp-other';
  writeFileSync(writesPath, JSON.stringify(manifest));
  const before = snapshotObjectFiles(root);
  await assert.rejects(saver.collectThreadGarbage('thread-1'), /identity does not match its path/);
  await assert.rejects(saver.put(config, checkpoint('cp-2', {}), { source: 'loop', step: 2, parents: {} }),
    /identity does not match its path/);
  assert.deepEqual(snapshotObjectFiles(root), before);
  writeFileSync(writesPath, original);
  assert.equal((await saver.getTuple(config))?.pendingWrites?.length, 1);
});

test('advancing a checkpoint does not reread unrelated subgraph manifests or payloads', async (t) => {
  const root = createTempDir(t);
  const saver = new FileSaver(join(root, 'checkpoints.json'));
  const metadata = { source: 'loop' as const, step: 1, parents: {} };
  const config = await saver.put({ configurable: { thread_id: 'thread-1' } },
    checkpoint('cp-1', { status: 'initial' }), metadata);
  const thread = join(root, 'checkpoints', 'threads', 'thread-1');
  const unrelatedPaths = new Set<string>();
  for (let i = 0; i < 12; i++) {
    const namespace = `completed-child-${i}`;
    const child = await saver.put({ configurable: { thread_id: 'thread-1', checkpoint_ns: namespace } },
      checkpoint('cp-1', { packet: { content: `${i}:` + 'x'.repeat(65_536) } }), metadata);
    await saver.putWrites(child, [['result', { child: i }]], `task-${i}`);
    const manifestPath = join(thread, 'manifests', namespace, 'cp-1.json');
    const writesPath = join(thread, 'writes', namespace, 'cp-1.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const writes = JSON.parse(readFileSync(writesPath, 'utf8'));
    unrelatedPaths.add(resolve(manifestPath));
    unrelatedPaths.add(resolve(writesPath));
    for (const hash of [manifest.channelValueRefs.packet.hash,
      ...Object.values(writes.writes).map((record) => (record as { valueHash: string }).valueHash)]) {
      unrelatedPaths.add(resolve(join(thread, 'objects', hash.slice(0, 2), hash.slice(2))));
    }
  }

  const unrelatedReads: string[] = [];
  const original = fs.readFileSync;
  fs.readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) => {
    if (typeof path === 'string' && unrelatedPaths.has(resolve(path))) unrelatedReads.push(path);
    return (original as (...args: unknown[]) => unknown)(path, ...rest);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    await saver.put(config, checkpoint('cp-2', { status: 'updated' }), metadata);
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
  assert.deepEqual(unrelatedReads, [], 'a small root update must not read completed child history');
  assert.deepEqual((await saver.getTuple({ configurable: { thread_id: 'thread-1' } }))?.checkpoint.channel_values,
    { status: 'updated' });
  await saver.collectThreadGarbage('thread-1');
  assert.equal((await saver.getTuple({ configurable: {
    thread_id: 'thread-1', checkpoint_ns: 'completed-child-0',
  } }))?.pendingWrites?.length, 1);
});

test('namespace-scoped checkpoint advancement validates reused objects and global maintenance still fails closed', async (t) => {
  const root = createTempDir(t);
  const saver = new FileSaver(join(root, 'checkpoints.json'));
  const metadata = { source: 'loop' as const, step: 1, parents: {} };
  let config = await saver.put({ configurable: { thread_id: 'thread-1' } },
    checkpoint('cp-1', { status: 'initial' }), metadata);
  const packet = { content: 'shared child object' };
  await saver.put({ configurable: { thread_id: 'thread-1', checkpoint_ns: 'child' } },
    checkpoint('cp-1', { packet }), metadata);
  saver.acquireHostWriterLease('namespace-preflight-test');
  t.after(() => saver.releaseHostWriterLease());
  const thread = join(root, 'checkpoints', 'threads', 'thread-1');
  const childPath = join(thread, 'manifests', 'child', 'cp-1.json');
  const childManifest = readFileSync(childPath);
  const hash = JSON.parse(childManifest.toString()).channelValueRefs.packet.hash as string;
  const objectPath = join(thread, 'objects', hash.slice(0, 2), hash.slice(2));
  const objectBytes = readFileSync(objectPath);
  writeFileSync(objectPath, 'corrupt');

  // This namespace cannot prune the damaged child and does not reuse its data.
  config = await saver.put(config, checkpoint('cp-2', { status: 'updated' }), metadata);
  const refPath = join(thread, 'refs', '__root__');
  const latestRef = readFileSync(refPath);
  const before = snapshotObjectFiles(root);
  await assert.rejects(saver.put(config, checkpoint('cp-3', { packet }), metadata), /object hash mismatch/);
  await assert.rejects(saver.putWrites(config, [['packet', packet]], 'new-task'), /object hash mismatch/);
  assert.deepEqual(readFileSync(refPath), latestRef);
  assert.equal(existsSync(join(thread, 'manifests', '__root__', 'cp-3.json')), false);
  assert.equal(existsSync(join(thread, 'writes', '__root__', 'cp-2.json')), false);
  await assert.rejects(saver.collectThreadGarbage('thread-1'), /object hash mismatch/);
  await assert.rejects(saver.runHostStartupMaintenance(), /object hash mismatch/);
  assert.throws(() => new FileSaver(join(root, 'checkpoints.json')), /object hash mismatch/);
  assert.deepEqual(readFileSync(childPath), childManifest);
  assert.deepEqual(snapshotObjectFiles(root), before);
  assert.deepEqual((await saver.getTuple(config))?.checkpoint.channel_values, { status: 'updated' });

  writeFileSync(objectPath, objectBytes);
  const recovered = await saver.put(config, checkpoint('cp-3', { packet }), metadata);
  await saver.collectThreadGarbage('thread-1');
  assert.deepEqual((await saver.getTuple(recovered))?.checkpoint.channel_values, { packet });
});
