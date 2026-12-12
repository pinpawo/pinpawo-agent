import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildOrchestratorRunInput, buildReviewSpec } from '@pinpawo/pet-agent';
import { buildHostRuntimeConfig } from '../config/runtimeConfig';
import { FileSaver } from '../fileSaver';
import { createResidentPet, createResidentPetInteraction, createResidentPetRuntime, createResidentPetSessions } from '../residentPetHost';
import { ensureActiveTuiSession } from '../session/tuiSessionRegistry';
import { createTestModelProfiles } from '../testing/modelProfiles';
import { HostToolkitInventoryStore } from '../toolkits/toolkitInventory';
import type { PetDispatchLifecycleEvent } from './contracts';
import { readPetInvocationContext } from './petInvocationContext';
import { ResidentReviewStore } from './reviewDispatch';
import { readResidentPetRuntimeContext } from './runtimeContext';

const original = {
  dispatchId: 'D1', request: 'inspect', scope: { namespace: 'channel', id: 'one' },
  sourceMessageId: 'original-message',
  systemPromptSections: [{ id: 'channel:collaboration', owner: 'channel', content: 'before restart' }],
  hint: { source: 'channel' as const, instruction: 'original instruction', focus: 'original focus' },
};
const answer = (requestId: string, interruptId = 'I1') => ({
  requestId, interruptId, value: { decisions: [{ interactionId: 'action', selectedOptionId: 'approve' }] },
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'resident-review-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const file = runtimeConfig.tuiSessionPath;
  const initial = new ResidentReviewStore(file);
  const session = ensureActiveTuiSession(initial.state, 'pet', 'test-profile');
  const { runId } = buildOrchestratorRunInput([]);
  initial.bind(session, runId, original);
  const review = buildReviewSpec({ id: 'action', view: { kind: 'plain', body: 'Test action' },
    options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }] });
  const pause = (interruptId: string) => ({ interruptId, payload: { kind: 'human_review' as const, reviews: [review] } });
  let pending: ReturnType<typeof pause> | null = pause('I1');
  const calls: unknown[] = [];
  const events: PetDispatchLifecycleEvent[] = [];
  t.after(() => rm(root, { recursive: true, force: true }));
  const start = async () => {
    const runtime = await createResidentPetRuntime({
      petId: 'pet', petName: 'Pet', runtimeConfig, sessionStatePath: file,
      modelProfiles: createTestModelProfiles(), capabilities: [], toolkitInventory: new HostToolkitInventoryStore(),
      toolAuthorizationMode: 'require_authorization', autoAuthorizationSafetyLevel: 'strict',
      checkpointer: new FileSaver(runtimeConfig.checkpointPath),
      graphService: {
        readThreadState: async () => ({ runId, messages: [], pendingInterrupt: pending, acceptsResume: !!pending, currentPlan: null }),
      } as never,
      runAgentTurn: async ({ setup, request, emitEvent }) => {
        calls.push([readPetInvocationContext(), setup.input.threadId, setup.input.context?.systemPromptSections?.at(-1),
          setup.input.context?.hint]);
        if (pending?.interruptId === 'I1') {
          pending = pause('I2');
          // The return value alone must settle ownership, even without events.
          return { status: 'waiting', pendingInterrupt: pending };
        }
        pending = null;
        emitEvent({ type: 'message.completed', requestId: request.requestId, messageId: 'reply', role: 'assistant', text: 'done' });
        return { status: 'completed', reply: 'done' };
      },
    });
    const { dispatch, close } = createResidentPet(runtime);
    const interaction = createResidentPetInteraction(runtime);
    const sessions = createResidentPetSessions(runtime);
    const { reviews } = readResidentPetRuntimeContext(runtime);
    dispatch.onDispatchLifecycle(event => events.push(event));
    t.after(close);
    return { dispatch, interaction, reviews, close, snapshot: () => sessions.snapshot(session.id) };
  };
  return { file, session, runId, calls, events, start, initial, clearPause: () => { pending = null; } };
}

test('two resident restarts keep the same run and transfer the original context even without a pause event', async t => {
  const { session, runId, start, calls, events, file } = await fixture(t);
  const first = await start();
  const onDisk: unknown[] = [];
  const observe = (state: string) => {
    const { binding, receipt } = JSON.parse(readFileSync(file, 'utf8')).studioReviews[session.id];
    onDisk.push([state, binding.dispatch.dispatchId, binding.dispatch.scope, receipt]);
  };
  first.dispatch.onDispatchLifecycle(event => observe(event.state));
  first.interaction.subscribe(frame => {
    if (frame.type === 'event' && frame.event.type === 'run.started') observe(frame.event.type);
  });
  await assert.rejects(first.dispatch.review(session.id, answer('stale', 'old')), { code: 'review_closed' });
  assert.equal(events.length, 0);
  await first.interaction.request({ type: 'interrupt.resume', ...answer('Q2') });
  const receipt = (await first.snapshot()).reviewDispatchReceipt;
  assert.ok(receipt?.dispatchId && receipt.dispatchId !== 'D1');
  assert.equal(receipt.status, 'consumed');
  const admitted = { dispatchId: receipt.dispatchId, requestId: 'Q2', interruptId: 'I1', status: 'admitted' };
  assert.deepEqual(onDisk, [
    ['running', 'D1', original.scope, admitted],
    ['run.started', 'D1', original.scope, admitted],
    ['waiting', receipt.dispatchId, original.scope, receipt],
  ]);
  await assert.rejects(first.dispatch.dispatch({ request: 'reuse', dispatchId: receipt.dispatchId }), /already been admitted/);
  await first.close();

  const second = await start();
  const restored = await second.snapshot();
  assert.equal(restored.session.pendingInterrupt?.interruptId, 'I2');
  assert.deepEqual(restored.reviewDispatchReceipt, receipt);
  assert.equal(second.reviews.read(session.id)?.binding?.runId, runId);
  await assert.rejects(second.dispatch.review(session.id, answer('stale-again')), { code: 'review_closed' });
  await second.dispatch.review(session.id, answer('Q3', 'I2'));
  await second.close();
  assert.deepEqual(events.map(e => e.state), ['running', 'waiting', 'running', 'message', 'completed']);
  const last = events.at(-1)!;
  assert.equal(last.resumesDispatchId, receipt.dispatchId);
  assert.notEqual(last.dispatchId, receipt.dispatchId);
  assert.ok(events.every(event => event.sourceMessageId === original.sourceMessageId && event.origin === undefined));
  assert.deepEqual(calls, [receipt.dispatchId, last.dispatchId].map(dispatchId => [
    { petId: 'pet', sessionId: session.id, dispatchId, scope: original.scope },
    session.threadId, original.systemPromptSections[0], original.hint,
  ]));
  const final = await start();
  assert.equal(final.reviews.read(session.id)?.binding, undefined);
  assert.deepEqual((await final.snapshot()).reviewDispatchReceipt,
    { dispatchId: last.dispatchId, requestId: 'Q3', interruptId: 'I2', status: 'consumed' });
});

for (const disappeared of [false, true]) {
  test(`restart from durable admission fences both clients, original interrupt disappeared = ${disappeared}`, async t => {
    const { initial, session, runId, start, calls, events, clearPause } = await fixture(t);
    const identity = { runId, requestId: 'Q2', interruptId: 'I1', dispatchId: 'D2', resumesDispatchId: 'D1' };
    assert.throws(() => initial.admit(session, { ...identity, runId: 'different' }));
    assert.throws(() => initial.admit(session, { ...identity, dispatchId: 'D1' }));
    assert.throws(() => initial.admit(session, { ...identity, resumesDispatchId: 'other' }));
    initial.admit(session, identity);
    if (disappeared) clearPause();
    const restarted = await start();
    const snapshot = await restarted.snapshot();
    assert.deepEqual(snapshot.reviewDispatchReceipt, { dispatchId: 'D2', requestId: 'Q2', interruptId: 'I1', status: 'unknown' });
    assert.equal(snapshot.session.pendingInterrupt, null);
    assert.equal(restarted.reviews.read(session.id)?.binding?.dispatch?.dispatchId, 'D1');
    await assert.rejects(restarted.dispatch.review(session.id, answer('repeat')), { code: 'review_closed' });
    await restarted.interaction.request({ type: 'interrupt.resume', ...answer('native') });
    await restarted.interaction.request({ type: 'chat_request', requestId: 'new', message: 'ordinary input' });
    await assert.rejects(restarted.dispatch.dispatch({ session: { id: session.id }, scope: original.scope,
      request: 'new', delivery: 'idle-only' }));
    assert.equal(calls.length, 0);
    assert.equal(events.length, 0);
  });
}

test('failed admission starts nothing and a failed settlement suppresses both completion and delivery', async t => {
  const { session, start, calls, events, file } = await fixture(t);
  const host = await start();
  const fail = t.mock.method(host.reviews, 'save', () => { throw new Error('Storage unavailable'); });
  await assert.rejects(host.dispatch.review(session.id, answer('refused')), /Storage unavailable/);
  assert.equal(host.reviews.read(session.id)?.receipt, undefined);
  assert.equal(calls.length, 0);
  assert.equal(events.length, 0);
  fail.mock.restore();
  await host.interaction.request({ type: 'interrupt.resume', ...answer('first') });
  const prior = (await host.snapshot()).reviewDispatchReceipt!.dispatchId;
  const save = host.reviews.save;
  const seen: string[] = [];
  host.interaction.subscribe(frame => {
    if (frame.type === 'event' && frame.event.requestId === 'second') seen.push(frame.event.type);
  });
  t.mock.method(host.reviews, 'save', () => {
    const receipt = host.reviews.read(session.id)?.receipt;
    if (receipt?.requestId === 'second' && receipt.status === 'consumed') throw new Error('Settlement failed');
    save();
  });
  await host.interaction.request({ type: 'interrupt.resume', ...answer('second', 'I2') });
  assert.deepEqual(seen, ['run.started', 'error']);
  assert.deepEqual(events.map(e => e.state), ['running', 'waiting', 'running', 'failed']);
  assert.equal(events.at(-1)?.error, 'Settlement failed');
  assert.equal(host.reviews.read(session.id)?.receipt?.status, 'unknown');
  const saved = JSON.parse(await readFile(file, 'utf8')).studioReviews[session.id];
  assert.equal(saved.receipt.status, 'admitted');
  assert.equal(saved.binding.dispatch.dispatchId, prior);
  await host.close();
  const restarted = await start();
  assert.equal((await restarted.snapshot()).reviewDispatchReceipt?.status, 'unknown');
  assert.equal(calls.length, 2);
});

test('only the resident imports legacy records and a conflicting or malformed fence fails closed', async t => {
  const { session, file, initial, runId, start } = await fixture(t);
  const seed = (fields: object) => writeFile(file, JSON.stringify({
    ...initial.state, sessions: { [session.id]: { ...session, ...fields } },
  }));
  const pendingDispatch = { ...original, interruptId: 'I1' };
  await seed({ pendingDispatch });
  const restored = new ResidentReviewStore(file);
  const identity = { runId, requestId: 'Q', interruptId: 'I1', dispatchId: 'D2', resumesDispatchId: 'D1' };
  assert.throws(() => restored.admit(session, { ...identity, interruptId: 'different' }));
  const settle = restored.admit(session, identity);
  settle({ consumed: false, safeToRetry: true });
  assert.throws(() => settle({ consumed: true, pendingInterrupt: null }), /match admission/);
  const current = new ResidentReviewStore(file).read(session.id)!;
  assert.deepEqual(current.binding?.dispatch, original);
  assert.equal(current.binding?.runId, runId);
  assert.equal(current.receipt?.status, 'retryable');
  const prior = { requestId: 'Q', interruptId: 'I1', status: 'admitted' };
  await seed({ reviewSubmission: prior });
  const migrated = new ResidentReviewStore(file);
  migrated.save();
  const written = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(written.sessions[session.id], session);
  assert.deepEqual(written.studioReviews[session.id].receipt, { ...prior, status: 'unknown' });
  const restarted = await start();
  const snapshot = await restarted.snapshot();
  assert.equal(restarted.reviews.blocksInput(session.id), true);
  assert.equal(snapshot.session.pendingInterrupt, null);
  assert.equal('reviewDispatchReceipt' in snapshot, false);
  await restarted.close();
  for (const fields of [
    { pendingDispatch, standaloneRunId: runId }, { pendingDispatch: { ...pendingDispatch, scope: 'channel' } },
    { reviewDispatchReceipt: prior, reviewSubmission: prior }, { reviewSubmission: null },
    ...[{ dispatchId: '' }, { dispatchId: 5 }, { requestId: ' ' }, { interruptId: '' }, { decisions: [] }, { status: 'done' }]
      .map(change => ({ reviewDispatchReceipt: { ...prior, ...change } })),
  ]) {
    await seed(fields);
    assert.throws(() => new ResidentReviewStore(file));
  }
});
