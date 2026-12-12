import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createTuiSession,
  createTuiSessionForThread,
  ensureActiveTuiSession,
  listTuiSessions,
  loadTuiSessionState,
  resumeTuiSession,
  saveTuiSessionState,
  setTuiSessionPendingDispatch,
  updateTuiSessionSummary,
} from './tuiSessionRegistry';

test('tui session registry creates, lists, and resumes sessions without deleting old records', () => {
  const state = loadTuiSessionState('/path/that/does/not/exist.json');
  const first = ensureActiveTuiSession(
    state,
    'pet-a',
    'test-profile',
    new Date('2026-06-01T01:00:00.000Z'),
  );
  updateTuiSessionSummary(state, first.id, {
    title: 'first chat',
    messageCount: 2,
    updatedAt: '2026-06-01T01:01:00.000Z',
  });
  const second = createTuiSession(
    state,
    'pet-a',
    'test-profile',
    new Date('2026-06-01T02:00:00.000Z'),
  );

  assert.equal(state.activeSessionIds['pet-a'], second.id);
  assert.equal(Object.keys(state.sessions).length, 2);

  const resumed = resumeTuiSession(state, 'pet-a', first.id);
  assert.equal(resumed?.id, first.id);
  assert.equal(state.activeSessionIds['pet-a'], first.id);
  assert.deepEqual(listTuiSessions(state, 'pet-a').map((session) => [session.id, session.active]), [
    [second.id, false],
    [first.id, true],
  ]);
  assert.deepEqual(first.requiredInputModalities, ['text']);
});

test('tui session registry rejects unversioned and unsupported persisted state', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'pinpawo-tui-sessions-'));
  const filePath = path.join(tmp, 'tui-sessions.json');
  const unsupportedStates = [
    { 'pet-a': 'abc12345' },
    { version: 1, activeSessionIds: {}, sessions: {} },
    { version: 3, activeSessionIds: {}, sessions: {} },
    { version: 5, activeSessionIds: {}, sessions: {} },
  ];

  for (const persisted of [...unsupportedStates.map(state => JSON.stringify(state)), '{"version": 4,', 'null']) {
    await writeFile(filePath, persisted, 'utf8');
    assert.deepEqual(loadTuiSessionState(filePath), {
      version: 4,
      activeSessionIds: {},
      sessions: {},
    });
    assert.deepEqual(await readBackups(tmp), [persisted], 'the original bytes are kept before anything saves over them');
    await clearBackups(tmp);
  }
});

test('tui session registry keeps a valid or missing file without a backup and fails on read errors', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'pinpawo-tui-sessions-'));
  const filePath = path.join(tmp, 'tui-sessions.json');
  const state = loadTuiSessionState(filePath);
  ensureActiveTuiSession(state, 'pet-a', 'test-profile');
  saveTuiSessionState(state, filePath);
  assert.deepEqual(loadTuiSessionState(filePath), state);
  assert.deepEqual(await readBackups(tmp), []);
  const directory = path.join(tmp, 'is-a-directory.json');
  await mkdir(directory);
  assert.throws(() => loadTuiSessionState(directory), /EISDIR/);
});

test('tui session registry drops malformed current records', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'pinpawo-tui-sessions-'));
  const filePath = path.join(tmp, 'tui-sessions.json');
  const sessionId = 'pet-a:abc12345';
  const currentRecord = {
    id: sessionId,
    petId: 'pet-a',
    suffix: 'abc12345',
    threadId: 'petbot:tui:pet:pet-a:abc12345',
    modelProfileId: 'test-profile',
    requiredInputModalities: ['text'],
    title: 'Current session',
    messageCount: 1,
    createdAt: '2026-06-01T01:00:00.000Z',
    updatedAt: '2026-06-01T01:01:00.000Z',
  };
  const invalidRecords = [
    { ...currentRecord, id: undefined },
    { ...currentRecord, id: 'pet-a:different' },
    { ...currentRecord, threadId: undefined },
    { ...currentRecord, modelProfileId: undefined },
    { ...currentRecord, requiredInputModalities: undefined },
    { ...currentRecord, requiredInputModalities: ['image'] },
    { ...currentRecord, requiredInputModalities: ['text', 'audio'] },
    { ...currentRecord, title: undefined },
    { ...currentRecord, messageCount: undefined },
    { ...currentRecord, messageCount: -1 },
    { ...currentRecord, messageCount: 1.5 },
  ];

  for (const record of invalidRecords) {
    await writeFile(filePath, JSON.stringify({
      version: 4,
      activeSessionIds: { 'pet-a': sessionId },
      sessions: { [sessionId]: record },
    }), 'utf8');
    assert.deepEqual(loadTuiSessionState(filePath), {
      version: 4,
      activeSessionIds: {},
      sessions: {},
    });
    assert.equal((await readBackups(tmp)).length, 1, 'a dropped record keeps the original file');
    await clearBackups(tmp);
  }
});

test('tui session registry persists an adopted opaque checkpoint thread', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'pinpawo-tui-sessions-'));
  const filePath = path.join(tmp, 'tui-sessions.json');
  const state = loadTuiSessionState('/missing.json');
  const adopted = createTuiSessionForThread(
    state,
    'planner',
    'test-profile',
    'studio:legacy:pet:planner',
    new Date('2026-06-01T01:00:00.000Z'),
  );

  saveTuiSessionState(state, filePath);
  const restored = loadTuiSessionState(filePath);

  assert.equal(restored.activeSessionIds.planner, adopted.id);
  assert.equal(restored.sessions[adopted.id]?.threadId, 'studio:legacy:pet:planner');
});

test('tui session registry persists versioned state', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'pinpawo-tui-sessions-'));
  const filePath = path.join(tmp, 'tui-sessions.json');
  const state = loadTuiSessionState('/missing.json');
  const session = ensureActiveTuiSession(
    state,
    'pet-a',
    'test-profile',
    new Date('2026-06-01T01:00:00.000Z'),
  );
  updateTuiSessionSummary(state, session.id, { title: 'persisted', messageCount: 3 });
  // The field is still round-tripped so existing session files stay readable,
  // even though modalities are now derived from the transcript.
  state.sessions[session.id]!.requiredInputModalities = ['text', 'image'];

  saveTuiSessionState(state, filePath);
  const raw = JSON.parse(await readFile(filePath, 'utf8')) as { version?: number };
  const restored = loadTuiSessionState(filePath);

  assert.equal(raw.version, 4);
  assert.equal(restored.sessions[session.id]?.title, 'persisted');
  assert.equal(restored.sessions[session.id]?.messageCount, 3);
  assert.equal(restored.sessions[session.id]?.modelProfileId, 'test-profile');
  assert.deepEqual(
    restored.sessions[session.id]?.requiredInputModalities,
    ['text', 'image'],
  );
});

test('tui session registry persists a suspended dispatch across restart and summary updates', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tui-pending-dispatch-'));
  const filePath = path.join(dir, 'sessions.json');
  const state = loadTuiSessionState(filePath);
  const session = ensureActiveTuiSession(state, 'pet', 'test-profile');
  const pendingDispatch = { interruptId: 'review-1', dispatchId: 'dispatch-1', request: 'do it', scope: { namespace: 'channel', id: 'ch-1' }, systemPromptSections: [{ id: 'channel:collaboration', owner: 'channel', content: 'original channel prompt' }], hint: { source: 'channel', instruction: 'original instruction', focus: 'original focus' } };
  setTuiSessionPendingDispatch(state, session.id, pendingDispatch);
  updateTuiSessionSummary(state, session.id, { title: 'renamed' });
  saveTuiSessionState(state, filePath);
  assert.deepEqual(loadTuiSessionState(filePath).sessions[session.id]?.pendingDispatch, pendingDispatch);

  const { hint: _hint, ...legacyPending } = pendingDispatch;
  setTuiSessionPendingDispatch(state, session.id, legacyPending);
  saveTuiSessionState(state, filePath);
  const legacy = loadTuiSessionState(filePath).sessions[session.id]?.pendingDispatch;
  assert.deepEqual(legacy, legacyPending);
  assert.equal(Object.hasOwn(legacy!, 'hint'), false);

  setTuiSessionPendingDispatch(state, session.id, null);
  saveTuiSessionState(state, filePath);
  assert.equal('pendingDispatch' in loadTuiSessionState(filePath).sessions[session.id]!, false);

  const raw = JSON.parse(await readFile(filePath, 'utf-8'));
  raw.sessions[session.id].pendingDispatch = { interruptId: 'review-1', dispatchId: 'dispatch-1', request: 'x', scope: { namespace: '' } };
  await writeFile(filePath, JSON.stringify(raw));
  const reloaded = loadTuiSessionState(filePath).sessions[session.id];
  assert.ok(reloaded, 'a malformed suspension does not drop the session');
  assert.equal(reloaded.pendingDispatch, undefined);
  assert.deepEqual(await readBackups(dir), [JSON.stringify(raw)], 'the dropped suspension stays in the backup');
});

test('tui session registry keeps a backup through load and save when a container or field is discarded', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pinpawo-tui-sessions-'));
  const filePath = path.join(dir, 'tui-sessions.json');
  const seed = loadTuiSessionState(filePath);
  const session = ensureActiveTuiSession(seed, 'pet-a', 'test-profile');
  const cases = [
    { version: 4, activeSessionIds: { 'pet-a': session.id }, sessions: [session] },
    { version: 4, activeSessionIds: [session.id], sessions: { [session.id]: session } },
    { version: 4, activeSessionIds: { 'pet-a': 7 }, sessions: { [session.id]: session } },
    { version: 4, activeSessionIds: { 'pet-a': session.id }, sessions: { [session.id]: {
      ...session,
      pendingDispatch: { interruptId: 'review-1', dispatchId: 'dispatch-1', request: 'x', scope: 'channel' },
    } } },
  ];
  for (const persisted of cases) {
    const original = JSON.stringify(persisted);
    await writeFile(filePath, original, 'utf8');
    const state = loadTuiSessionState(filePath);
    ensureActiveTuiSession(state, 'pet-a', 'test-profile');
    saveTuiSessionState(state, filePath);
    assert.deepEqual(await readBackups(dir), [original]);
    await clearBackups(dir);
  }
});

async function readBackups(dir: string) {
  const names = (await readdir(dir)).filter(name => name.includes('.unreadable-'));
  return Promise.all(names.map(name => readFile(path.join(dir, name), 'utf8')));
}

async function clearBackups(dir: string) {
  for (const name of (await readdir(dir)).filter(name => name.includes('.unreadable-'))) {
    await rm(path.join(dir, name));
  }
}

test('tui session registry retains a session with native PDF modality on reload', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pinpawo-pdf-session-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'sessions.json');
  const state = loadTuiSessionState(filePath);
  const session = ensureActiveTuiSession(state, 'pdf-pet', 'pdf-profile');
  session.requiredInputModalities = ['text', 'image', 'file'];
  saveTuiSessionState(state, filePath);

  const restored = loadTuiSessionState(filePath);
  assert.deepEqual(restored, state);
  assert.deepEqual(restored.sessions[session.id]?.requiredInputModalities, ['text', 'image', 'file']);
  assert.deepEqual(await readBackups(dir), []);
});

test('previous draft receipt imports once, never reopens an uncertain answer or keeps two sources', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'tui-review-receipt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sessions.json');
  const state = loadTuiSessionState(file);
  const session = ensureActiveTuiSession(state, 'pet', 'test-profile');
  const prior = { requestId: 'Q', interruptId: 'I', status: 'admitted' };
  const seed = (record: unknown) => writeFile(file, JSON.stringify({ ...state, sessions: { [session.id]: record } }));
  await seed({ ...session, reviewSubmission: prior });
  const imported = loadTuiSessionState(file);
  assert.deepEqual(imported.sessions[session.id]?.reviewDispatchReceipt, { ...prior, status: 'unknown' });
  saveTuiSessionState(imported, file);
  const written = JSON.parse(await readFile(file, 'utf8')).sessions[session.id];
  assert.equal('reviewSubmission' in written, false);
  assert.deepEqual(written.reviewDispatchReceipt, { ...prior, status: 'unknown' });
  for (const invalid of [
    { ...written, reviewSubmission: prior },
    { ...session, reviewSubmission: null },
    { ...session, reviewDispatchReceipt: { ...prior, dispatchId: '' } },
    { ...session, reviewDispatchReceipt: { ...prior, dispatchId: 5 } },
    { ...session, reviewDispatchReceipt: { ...prior, requestId: ' ' } },
    { ...session, reviewDispatchReceipt: { ...prior, interruptId: '' } },
    { ...session, reviewDispatchReceipt: { ...prior, decisions: [] } },
    { ...session, reviewDispatchReceipt: { ...prior, status: 'done' } },
  ]) {
    await seed(invalid);
    assert.equal(loadTuiSessionState(file).sessions[session.id], undefined);
  }
});
