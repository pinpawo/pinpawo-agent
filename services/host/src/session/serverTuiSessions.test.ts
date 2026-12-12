import { executeReviewDispatch } from '../host/reviewDispatch';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import {
  stampAgentMessageCreatedAt,
} from '@pinpawo/pet-agent';
import test from 'node:test';
import { MemorySaver } from '@langchain/langgraph';
import { setAgentMessageMetadata } from '../../../../packages/pet-agent/src/agent/messages';
import { createEmptyTuiSessionState } from './tuiSessionRegistry';
import {
  ServerTuiSessionService,
  readTuiCheckpointInputModalities,
  readTuiCheckpointMessages,
  readTuiCheckpointTokenUsage,
  summarizeTuiCheckpointMessages,
  type TuiSessionCheckpointer,
} from './serverTuiSessions';
import { createLocalChatHumanMessage } from '../agent/chatMessageInput';
import { createChatHostDepsStore, type ServerDeps } from '../serverTypes';
import { buildHostRuntimeConfig } from '../config/runtimeConfig';
import {
  createTestModelProfiles,
  createTestModelServerDeps,
} from '../testing/modelProfiles';
import { HostToolkitInventoryStore } from '../toolkits/toolkitInventory';

const TEST_MODEL_PROFILE_ID = 'test-profile';


test('ServerTuiSessionService creates sessions without deleting earlier ones', () => {
  const state = createEmptyTuiSessionState();
  let failSave = false;
  const service = new ServerTuiSessionService({
    runtimeConfig: buildHostRuntimeConfig('/tmp/pinpawo-session-test'),
    state,
    saveState: () => {
      if (failSave) throw new Error('session store unavailable');
    },
    defaultModelProfileId: TEST_MODEL_PROFILE_ID,
  });

  const first = service.getActiveSession('pet-a');
  const second = service.createNewSession('pet-a');
  assert.equal(service.getChatThreadId('pet-a'), second.threadId);
  assert.ok(state.sessions[first.id]);

  failSave = true;
  assert.throws(() => service.createNewSession('pet-a'), /session store unavailable/);
  assert.equal(state.activeSessionIds['pet-a'], second.id);
  assert.deepEqual(Object.keys(state.sessions).sort(), [first.id, second.id].sort());
});

test('ServerTuiSessionService rolls back a model selection when persistence fails', () => {
  const state = createEmptyTuiSessionState();
  let failSave = false;
  const service = new ServerTuiSessionService({
    runtimeConfig: buildHostRuntimeConfig('/tmp/pinpawo-session-test'),
    state,
    saveState: () => {
      if (failSave) {
        throw new Error('session store unavailable');
      }
    },
    defaultModelProfileId: TEST_MODEL_PROFILE_ID,
  });
  const session = service.getActiveSession('pet-a');
  failSave = true;

  assert.throws(
    () => service.selectModelProfile('pet-a', session.id, 'secondary'),
    /session store unavailable/,
  );
  assert.equal(state.sessions[session.id], session);
  assert.equal(
    state.sessions[session.id]?.modelProfileId,
    TEST_MODEL_PROFILE_ID,
  );
});

test('ServerTuiSessionService resumes with one save and rolls back when it fails', async () => {
  const state = createEmptyTuiSessionState();
  let saves = 0;
  let failSave = false;
  const service = new ServerTuiSessionService({
    runtimeConfig: buildHostRuntimeConfig('/tmp/pinpawo-session-test'),
    state,
    saveState: () => {
      saves += 1;
      if (failSave) throw new Error('session store unavailable');
    },
    defaultModelProfileId: TEST_MODEL_PROFILE_ID,
  });
  const first = service.getActiveSession('pet-a');
  const second = service.createNewSession('pet-a');
  const deps = { petId: 'pet-a' } as ServerDeps;
  service.readSessionCheckpointPoint = async (_deps, session) => ({
    sessionId: session.id,
    modelProfileId: session.modelProfileId,
    requiredInputModalities: [],
    messages: [{ id: 'm-1', role: 'user', text: 'Resumed title' }],
    sessionTokenUsage: null,
    pendingInterrupt: null,
    currentPlan: null,
  });

  failSave = true;
  const before = saves;
  await assert.rejects(service.resumeSession(deps, first.id), /session store unavailable/);
  assert.equal(saves - before, 1);
  assert.equal(state.activeSessionIds['pet-a'], second.id);
  assert.equal(state.sessions[first.id], first);

  failSave = false;
  const resumedSaves = saves;
  const resumed = await service.resumeSession(deps, first.id);
  assert.equal(saves - resumedSaves, 1);
  assert.equal(state.activeSessionIds['pet-a'], first.id);
  assert.equal(resumed.session.id, first.id);
  assert.equal(state.sessions[first.id]?.title, 'Resumed title');
});

test('ServerTuiSessionService rolls back image requirements when persistence fails', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'pinpawo-image-ledger-save-'));
  const imagePath = join(root, 'image.png');
  await fs.writeFile(imagePath, Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('ledger-save'),
  ]));
  const state = createEmptyTuiSessionState();
  let failSave = false;
  const service = new ServerTuiSessionService({
    state,
    saveState: () => {
      if (failSave) {
        throw new Error('session store unavailable');
      }
    },
    runtimeConfig: buildHostRuntimeConfig(root),
    defaultModelProfileId: TEST_MODEL_PROFILE_ID,
  });
  const session = service.getActiveSession('pet-a');
  failSave = true;

  try {
    await assert.rejects(
      () => service.createUserMessage({
        petId: 'pet-a',
        ...createTestModelServerDeps({
          inputModalities: ['text', 'image'],
        }),
      } as never, 'describe this image', [{
        id: 'image-1',
        source: 'local-path',
        kind: 'file',
        path: imagePath,
        name: 'image.png',
      }]),
      /session store unavailable/,
    );
    assert.equal(state.sessions[session.id], session);
    assert.deepEqual(
      state.sessions[session.id]?.requiredInputModalities,
      ['text'],
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('ServerTuiSessionService injects active session createdAt into runtime environment', () => {
  const state = createEmptyTuiSessionState();
  const service = new ServerTuiSessionService({
    runtimeConfig: buildHostRuntimeConfig('/tmp/pinpawo-session-test'),
    state,
    saveState: () => {},
    defaultModelProfileId: TEST_MODEL_PROFILE_ID,
  });
  const session = service.getActiveSession('pet-a');
  const setup = service.buildChatSetup({
    petId: 'pet-a',
    ...createTestModelServerDeps(),
    runtimeConfig: buildHostRuntimeConfig('/tmp/pinpawo-tui-workdir'),
  } as never, {
    pet: {
      id: 'pet-a',
      name: 'Paw',
    },
  });

  assert.ok(setup.input.context?.systemPromptSections?.some(({ content }) => content.includes(session.createdAt)));
  assert.equal(setup.input.context?.workdir, '/tmp/pinpawo-tui-workdir');
});

test('runtime config updates reach the next chat setup through the normalized deps store', () => {
  const service = new ServerTuiSessionService({
    runtimeConfig: buildHostRuntimeConfig('/tmp/pinpawo-session-test'),
    state: createEmptyTuiSessionState(),
    saveState: () => {},
    defaultModelProfileId: TEST_MODEL_PROFILE_ID,
  });
  const runtimeDeps = createChatHostDepsStore({
    petId: 'pet-a',
    modelProfiles: createTestModelProfiles(),
    toolAuthorizationMode: 'require_authorization',
    autoAuthorizationSafetyLevel: 'strict',
    runtimeConfig: buildHostRuntimeConfig('/tmp/pinpawo-policy-update'),
    toolkitInventory: new HostToolkitInventoryStore(),
    capabilityCatalog: createTestModelServerDeps().capabilityCatalog,
  });
  const context = {
    pet: {
      id: 'pet-a',
      name: 'Paw',
    },
  };

  const beforeDeps = runtimeDeps.get();
  const before = service.buildChatSetup(beforeDeps, context);
  runtimeDeps.updateToolAuthorizationMode('auto_authorization', 'strict');
  const afterDeps = runtimeDeps.get();
  const after = service.buildChatSetup(afterDeps, context);

  assert.notEqual(afterDeps, beforeDeps);
  assert.equal(Object.isFrozen(afterDeps), true);
  assert.equal(Object.isFrozen(afterDeps.modelProfiles), true);
  assert.equal(before.input.globalReviewPolicy?.mode, 'require_authorization');
  assert.equal(after.input.globalReviewPolicy?.mode, 'auto_authorization');
});

test('ServerTuiSessionService reads one checkpoint point for messages and pending review', async () => {
  const state = createEmptyTuiSessionState();
  const review = {
    id: 'review-current',
    schemaVersion: 1,
    view: { kind: 'plain' as const, body: 'Approve?' },
    options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' as const } }],
  };
  let capturedThreadId: string | undefined;
  let readCount = 0;
  let allowMessageRead = true;
  const checkpointer = {
    deleteThread: async () => {},
  } as unknown as TuiSessionCheckpointer;
  const service = new ServerTuiSessionService({
    runtimeConfig: buildHostRuntimeConfig('/tmp/pinpawo-session-test'),
    state,
    saveState: () => {},
    checkpointer,
    graphService: {
      readThreadState: async (setup: { input: { threadId?: string } }) => {
        readCount += 1;
        capturedThreadId = setup.input.threadId;
        return {
          get messages() {
            assert.ok(allowMessageRead, 'a review-only read must not project messages');
            return [new HumanMessage('checkpoint prompt')];
          },
          pendingInterrupt: { interruptId: 'interrupt-1', payload: { kind: 'human_review', reviews: [review] } },
          acceptsResume: true,
        };
      },
    } as never,
    loadContext: async () => ({
      pet: {
        id: 'pet-a',
        name: 'Paw',
      },
    }),
    defaultModelProfileId: TEST_MODEL_PROFILE_ID,
  });

  const session = service.getActiveSession('pet-a');
  const deps = {
    runtimeConfig: buildHostRuntimeConfig('/tmp/pinpawo-session-test'),
    petId: 'pet-a',
    ...createTestModelServerDeps(),
  } as ServerDeps;
  const checkpoint = await service.readActiveCheckpointPoint(deps);

  assert.deepEqual(checkpoint.pendingInterrupt, {
    sessionId: session.id,
    interruptId: 'interrupt-1',
    payload: { kind: 'human_review', reviews: [review] },
  });
  assert.deepEqual(checkpoint.messages, [{ role: 'user', text: 'checkpoint prompt' }]);
  assert.equal(checkpoint.sessionTokenUsage, null);
  assert.equal(capturedThreadId, session.threadId);
  assert.equal(readCount, 1);

  allowMessageRead = false;
  const other = service.createNewSession('pet-a');
  assert.deepEqual(await service.readSessionPendingInterrupt(deps, session), checkpoint.pendingInterrupt);
  assert.equal(capturedThreadId, session.threadId);
  assert.equal(service.getActiveSessionId('pet-a'), other.id);
  assert.equal(readCount, 2);
});

test('reserved dispatch sessions retry failed persistence without changing the active TUI session', () => {
  const state = createEmptyTuiSessionState();
  let fail = false;
  const service = new ServerTuiSessionService({ state, runtimeConfig: buildHostRuntimeConfig('/tmp/pinpawo-reserved-test'),
    saveState: () => { if (fail) throw Error('disk unavailable'); },
    checkpointer: new MemorySaver(),
    defaultModelProfileId: TEST_MODEL_PROFILE_ID,
  });
  const active = service.getActiveSession('pet-a');
  const id = 'pet-a:12345678';
  fail = true;
  assert.throws(() => service.ensureDispatchSession('pet-a', id, true), /disk/);
  assert.equal(state.sessions[id], undefined);
  fail = false;
  const reserved = service.ensureDispatchSession('pet-a', id, true);
  assert.equal(service.ensureDispatchSession('pet-a', id, true), reserved);
  assert.equal(service.getActiveSessionId('pet-a'), active.id);
  assert.throws(() => service.ensureDispatchSession('pet-b', id), /another Pet/);
  delete state.sessions[id];
  assert.throws(() => service.ensureDispatchSession('pet-a', id), /no longer exists/);
});

test('a review fence must persist before admission and cannot be rolled open by a failed settlement write', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'pinpawo-review-restart-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const options = { runtimeConfig, defaultModelProfileId: TEST_MODEL_PROFILE_ID };
  const service = new ServerTuiSessionService(options);
  const session = service.getActiveSession('pet');
  const keys = { requestId: 'request', interruptId: 'review', dispatchId: 'answer' };
  const attempt = { ...keys, resumesDispatchId: 'dispatch', phase: 'admit' } as const;
  service.setPendingDispatch(session.id, { dispatchId: 'dispatch', interruptId: 'review', request: 'fixture' });
  service.commitReviewDispatch(session.id, attempt);
  const restarted = new ServerTuiSessionService(options);
  const record = restarted.getSession('pet', session.id);
  assert.deepEqual(record?.reviewDispatchReceipt, { ...keys, status: 'unknown' });
  assert.equal(record?.pendingDispatch?.dispatchId, 'dispatch');
  assert.throws(() => restarted.commitReviewDispatch(session.id, { ...attempt, requestId: 'repeat' }));

  let fail = false;
  const transient = new ServerTuiSessionService({
    ...options, state: createEmptyTuiSessionState(),
    saveState: () => { if (fail) throw new Error('storage unavailable'); },
  });
  const { id } = transient.getActiveSession('pet');
  transient.setPendingDispatch(id, { dispatchId: 'dispatch', interruptId: 'review', request: 'fixture' });
  fail = true;
  assert.throws(() => transient.commitReviewDispatch(id, attempt), /storage unavailable/);
  assert.equal(transient.getSession('pet', id)?.reviewDispatchReceipt, undefined);
  fail = false;
  transient.commitReviewDispatch(id, attempt);
  fail = true;
  const settlement = {
    ...attempt, phase: 'settle', enteredRunner: true, pendingInterrupt: { interruptId: 'next' },
  } as const;
  assert.throws(() => transient.commitReviewDispatch(id, { ...settlement, dispatchId: 'wrong' }), /match admission/);
  assert.throws(() => transient.commitReviewDispatch(id, settlement), /storage unavailable/);
  assert.equal(transient.getSession('pet', id)?.pendingDispatch?.dispatchId, 'dispatch');
  assert.equal(transient.getSession('pet', id)?.pendingDispatch?.interruptId, 'review');
  assert.deepEqual(transient.getSession('pet', id)?.reviewDispatchReceipt, { ...keys, status: 'unknown' });
});

test('one registry commit transfers the resume owner and receipt, including across restart', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'pinpawo-dispatch-restart-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const options = { runtimeConfig: buildHostRuntimeConfig(root), defaultModelProfileId: TEST_MODEL_PROFILE_ID };
  const service = new ServerTuiSessionService(options);
  const { id } = service.getActiveSession('pet');
  service.setPendingDispatch(id, { request: 'work', runId: 'R1', dispatchId: 'D1', interruptId: 'I1' });
  const identity = { dispatchId: 'D2', resumesDispatchId: 'D1', runId: 'R1', requestId: 'Q2', interruptId: 'I1' };
  assert.throws(() => service.commitReviewDispatch(id, { ...identity, phase: 'admit', runId: 'R2' }));
  assert.throws(() => service.commitReviewDispatch(id, { ...identity, phase: 'admit', dispatchId: 'D1' }));
  assert.throws(() => service.commitReviewDispatch(id, { ...identity, phase: 'admit', resumesDispatchId: 'other' }));
  service.commitReviewDispatch(id, { ...identity, phase: 'admit' });
  service.commitReviewDispatch(id, { ...identity, phase: 'settle', enteredRunner: true,
    pendingInterrupt: { interruptId: 'I2' } });
  const restarted = new ServerTuiSessionService(options);
  const restored = restarted.getSession('pet', id)!;
  assert.deepEqual(restored.reviewDispatchReceipt,
    { dispatchId: 'D2', requestId: 'Q2', interruptId: 'I1', status: 'consumed' });
  assert.deepEqual(restored.pendingDispatch, { request: 'work', runId: 'R1', dispatchId: 'D2', interruptId: 'I2' });
  assert.throws(() => restarted.commitReviewDispatch(id, { ...identity, phase: 'admit' }));
  restarted.commitReviewDispatch(id, { dispatchId: 'D3', resumesDispatchId: 'D2', runId: 'R1',
    requestId: 'Q3', interruptId: 'I2', phase: 'admit' });
  assert.equal(restarted.getSession('pet', id)?.reviewDispatchReceipt?.dispatchId, 'D3');
});

test('failed standalone settlement notifies observers once, after fencing and without a synthetic Dispatch ID', async t => {
  const root = await fs.mkdtemp(join(tmpdir(), 'pinpawo-interactive-settlement-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const service = new ServerTuiSessionService({
    runtimeConfig: buildHostRuntimeConfig(root),
    state: createEmptyTuiSessionState(), defaultModelProfileId: TEST_MODEL_PROFILE_ID,
    saveState: state => {
      if (Object.values(state.sessions).some(s => s.reviewDispatchReceipt?.status === 'consumed')) {
        throw new Error('storage unavailable');
      }
    },
  });
  const { id } = service.getActiveSession('pet');
  service.bindStandaloneRun(id, 'R1');
  const seen: string[] = [];
  const outcome = await executeReviewDispatch({ requestId: 'Q', runId: 'R1', interruptId: 'I' }, {
    commit: update => service.commitReviewDispatch(id, update),
    execute: async attempt => {
      attempt.admit();
      attempt.enteredRunner = true;
      attempt.terminal = { type: 'message.completed', requestId: 'Q', messageId: 'M', role: 'assistant', text: 'done' };
      return { outcome: 'completed', reply: 'done', pendingInterrupt: null };
    },
    notify: event => {
      seen.push(event.type);
      assert.deepEqual(service.getSession('pet', id)?.reviewDispatchReceipt, {
        requestId: 'Q', interruptId: 'I', status: 'unknown',
      });
    },
  });
  assert.equal(outcome.outcome, 'failed');
  assert.deepEqual(seen, ['error']);
});
