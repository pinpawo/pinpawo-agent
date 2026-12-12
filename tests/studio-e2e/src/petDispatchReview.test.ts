import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createChannelPlugin } from '@pinpawo-plugin/channel';
import { createStudioHttpPlugin } from '@pinpawo-plugin/studio-http';
import { buildHostRuntimeConfig, createResidentPetHost, FileSaver, type PetDispatchLifecycleEvent } from 'pinpawo/host-runtime';
import { createTestModelProfiles } from '../../../services/host/src/testing/modelProfiles';
import { HostToolkitInventoryStore } from '../../../services/host/src/toolkits/toolkitInventory';
import { createChannelWithPets, createStudioWithPets } from '../../support/livePets';
import { readStudioSnapshot, scriptedReviewGraph, waitFor } from './reviewFixture';

const request = 'Inspect and report.';
const me = { kind: 'human' as const, id: 'local' };

async function openPet(t: TestContext, channel?: ReturnType<typeof createChannelPlugin>) {
  const root = await mkdtemp(join(tmpdir(), 'pet-review-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  let releaseTool!: () => void;
  const holdTool = new Promise<void>(resolve => { releaseTool = resolve; });
  const graph = scriptedReviewGraph({ holdTool });
  const host = await createResidentPetHost({
    petId: 'one', petName: 'One', runtimeConfig, modelProfiles: createTestModelProfiles(),
    toolAuthorizationMode: 'require_authorization', autoAuthorizationSafetyLevel: 'strict',
    capabilities: [], toolkitInventory: new HostToolkitInventoryStore(),
    checkpointer: new FileSaver(runtimeConfig.checkpointPath), sessionStatePath: runtimeConfig.tuiSessionPath,
    graphService: graph.createGraphService(),
  });
  const authToken = 'test-pet-review-token';
  const http = createStudioHttpPlugin({ authToken, port: 0 });
  const studio = await createStudioWithPets({
    studioId: 'pet-review', plugins: channel ? [channel, http] : [http],
    storage: { kind: 'sqlite', path: join(root, 'studio.sqlite') },
    pets: [{ registration: { petId: 'one', name: 'One' }, dispatch: host.resident.dispatch, sessions: host.sessions }],
  });
  t.after(async () => {
    releaseTool();
    await host.close();
    await studio.shutdown();
    await rm(root, { recursive: true, force: true });
  });
  // With no Channel plugin the shared test helper supplies only the required Pet owner.
  // With the plugin installed, keep the real owner idle to detect accidental delivery.
  const owner = channel && await createChannelWithPets(studio, channel.service, me, { title: 'Owner', pets: ['one'] });
  const lifecycle: PetDispatchLifecycleEvent[] = [];
  host.resident.dispatch.onDispatchLifecycle(event => lifecycle.push(event));
  const events: string[] = [];
  studio.subscribe(event => { events.push(event.type); });
  const endpoint = `http://127.0.0.1:${http.address()!.port}`;
  const post = (body: object) => fetch(`${endpoint}/dispatch`, {
    method: 'POST', headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ petId: 'one', ...body }),
  });
  const nativeSnapshot = async () => {
    const frame = await host.interaction.snapshot();
    assert.equal(frame.type, 'session.snapshot.result');
    assert.equal('reviewDispatchReceipt' in frame.snapshot || 'reviewDispatchReceipt' in frame.snapshot.session, false);
    return frame.snapshot.session;
  };
  const { sessionId } = await nativeSnapshot();
  const snapshot = () => readStudioSnapshot(endpoint, authToken, sessionId);
  const readPause = async () => {
    const paused = await snapshot();
    const pending = paused.session.pendingInterrupt;
    assert.ok(pending);
    assert.equal('reviewDispatchReceipt' in paused, false);
    assert.equal(graph.toolRuns, 0);
    const { interruptId } = pending;
    const run = graph.pauses.get(interruptId);
    assert.ok(run?.runId && run.threadId);
    assert.deepEqual(graph.supervisorRuns, [run.runId]);
    const answer = { requestId: 'answer', interruptId, value: { decisions: [{
      interactionId: pending.payload.interactions[0]!.interactionId, selectedOptionId: 'approve',
    }] } };
    return { run, answer, review: { kind: 'review', sessionId, ...answer } };
  };
  return { host, graph, owner, lifecycle, events, sessionId, post, nativeSnapshot, snapshot, readPause, releaseTool };
}

for (const installed of [false, true]) {
  test(`direct Studio POST /dispatch resumes one native run and delivers only in its Session (${installed ? 'idle Channel' : 'no Channel plugin'})`, async t => {
    const channel = installed ? createChannelPlugin({ httpRoute: false }) : undefined;
    const pet = await openPet(t, channel);
    const { host, graph, lifecycle, events, sessionId, post, snapshot } = pet;
    const accepted = await post({ request });
    assert.equal(accepted.status, 202);
    const receipt = await accepted.json();
    const original = receipt.invocationId;
    assert.ok(original);
    assert.deepEqual(receipt, { petId: 'one', invocationId: original });
    await waitFor(() => events.includes('dispatch.accepted') && events.includes('dispatch.waiting')
      && host.resident.dispatch.getQueueSnapshot().state === 'waiting');
    const { run, review } = await pet.readPause();
    assert.deepEqual(lifecycle.map(event => event.state), ['queued', 'running', 'waiting']);
    assert.ok(lifecycle.every(event => event.dispatchId === original));
    assert.equal(lifecycle.at(-1)?.pendingInterrupt?.interruptId, review.interruptId);

    const admitted = await post(review);
    assert.equal(admitted.status, 202);
    assert.deepEqual(await admitted.json(), { requestId: review.requestId });
    await waitFor(() => graph.toolRuns === 1);
    const running = await snapshot();
    assert.equal(running.session.activeRun?.requestId, review.requestId);
    assert.equal(running.session.pendingInterrupt, null);
    const dispatchId = lifecycle.at(-1)?.dispatchId;
    assert.ok(dispatchId && dispatchId !== original);
    const identity = { dispatchId, requestId: review.requestId, interruptId: review.interruptId };
    assert.deepEqual(running.reviewDispatchReceipt, { ...identity, status: 'admitted' });
    assert.equal((await pet.nativeSnapshot()).activeRun?.requestId, review.requestId);
    assert.equal((await post({ ...review, requestId: 'competing' })).status, 409);
    pet.releaseTool();

    await waitFor(() => events.includes('dispatch.completed'));
    const settled = await snapshot();
    assert.equal(settled.session.pendingInterrupt, null);
    assert.equal(settled.session.activeRun, null);
    assert.deepEqual(settled.reviewDispatchReceipt, { ...identity, status: 'consumed' });
    assert.deepEqual(graph.streams, [
      { threadId: run.threadId, resume: undefined }, { threadId: run.threadId, resume: review.interruptId },
    ]);
    assert.deepEqual(graph.supervisorRuns, [run.runId, run.runId]);
    assert.equal(graph.toolRuns, 1);
    const resumed = lifecycle.filter(event => event.resumesDispatchId === original);
    assert.deepEqual(resumed.map(event => event.state), ['running', 'message', 'completed']);
    assert.ok(resumed.every(event => event.dispatchId === dispatchId && event.sessionId === sessionId
      && event.requestId === review.requestId));
    assert.ok(lifecycle.every(event => !event.scope && !event.origin && !event.sourceMessageId));
    const replies = settled.session.timeline.flatMap(entry =>
      entry.type === 'message' && entry.role === 'assistant' && entry.status === 'completed' && entry.text ? [entry.text] : []);
    assert.deepEqual(replies, [`Fresh input 2: ${request}`]);
    assert.equal(resumed[1]!.message?.text, replies[0]);
    assert.equal((await pet.nativeSnapshot()).sessionId, sessionId);
    assert.equal(events.filter(type => type === 'dispatch.message').length, 1);
    assert.equal(events.some(type => type.startsWith('channel.message')), false);
    if (channel) {
      const { channelId } = pet.owner!.channel;
      assert.equal(await channel.service.getSession(channelId, 'one'), undefined);
      assert.deepEqual((await channel.service.readContext(me, channelId)).messages, []);
    }
  });
}

test('native TUI review on a Studio resident stays native during admission and settlement', async t => {
  const { host, graph, lifecycle, events, post, readPause, snapshot, releaseTool } = await openPet(t);
  await host.interaction.request({ type: 'chat_request', requestId: 'native', message: request });
  const { answer, review, run } = await readPause();
  assert.equal((await post(review)).status, 409);
  assert.equal(graph.toolRuns, 0);
  const completion = host.interaction.request({ type: 'interrupt.resume', ...answer });
  await waitFor(() => graph.toolRuns === 1);
  const running = await snapshot();
  assert.equal(running.session.activeRun?.requestId, answer.requestId);
  assert.equal(running.session.pendingInterrupt, null);
  assert.equal('reviewDispatchReceipt' in running, false);
  releaseTool();
  await completion;
  const settled = await snapshot();
  assert.equal(settled.session.pendingInterrupt, null);
  assert.equal(settled.session.activeRun, null);
  assert.equal('reviewDispatchReceipt' in settled, false);
  assert.deepEqual(graph.supervisorRuns, [run.runId, run.runId]);
  assert.equal(graph.toolRuns, 1);
  assert.deepEqual(lifecycle, []);
  assert.equal(events.some(type => type.startsWith('dispatch.')), false);
});
