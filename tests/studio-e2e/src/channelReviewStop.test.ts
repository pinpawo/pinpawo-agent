import { channelDispatchInput } from '../../support/channelDispatchInput';
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import type { AgentServerMessage } from '@pinpawo/agent-session';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachPetHead } from '../../../packages/studio/src/host/petHead';
import { createChannelPlugin } from '@pinpawo-plugin/channel';
import { createStudioHttpPlugin } from '@pinpawo-plugin/studio-http';

import { buildHostRuntimeConfig, createResidentPetHost, FileSaver } from 'pinpawo/host-runtime';
import { createTestModelProfiles } from '../../../services/host/src/testing/modelProfiles';
import { HostToolkitInventoryStore } from '../../../services/host/src/toolkits/toolkitInventory';
import { createChannelWithPets, createStudioWithPets } from '../../../tests/support/livePets';
import { createInvocationContextBridge } from './invocationContextBridge';
import { readStudioSnapshot, scriptedReviewGraph, waitFor } from './reviewFixture';
import { startResidentPetAgentSessionTransport } from '../../../services/host/src/wire/agentSessionRoute';

/** The local Host token's Studio client, as a Channel member. */
const me = { kind: 'human' as const, id: 'local' };

for (const decision of ['reject', 'cancel', 'disconnect after acceptance', 'setup failure then two approvals', 'restart between approvals'] as const) {
  test(`Channel review ${decision} releases queued messages and replyTo on the same binding`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'channel-review-stop-'));
    const runtimeConfig = buildHostRuntimeConfig(join(root, 'one'));
    const restart = decision === 'restart between approvals';
    const chained = restart || decision === 'setup failure then two approvals';
    const graph = scriptedReviewGraph({ askFirst: true, chained });
    const { pauses } = graph;
    let failSetup = false;
    let holdContext = false;
    let contextBlocked = false;
    let releaseContext!: () => void;
    const contextGate = new Promise<void>(resolve => { releaseContext = resolve; });
    const authToken = 'test-channel-review-token';
    const events: Array<{ type: string; payload?: any }> = [];
    const open = async () => {
      const contextBridge = createInvocationContextBridge();
      const checkpointer = new FileSaver(runtimeConfig.checkpointPath);
      const host = await createResidentPetHost({ petId: 'one', petName: 'One', runtimeConfig,
        resolveInvocationContext: contextBridge.resolveInvocationContext,
        modelProfiles: createTestModelProfiles(), toolAuthorizationMode: 'require_authorization', autoAuthorizationSafetyLevel: 'strict',
        ...(decision === 'disconnect after acceptance' || chained ? {
          loadContext: async () => {
            if (failSetup) {
              failSetup = false;
              throw new Error('Setup failed before graph execution.');
            }
            if (holdContext) {
              holdContext = false;
              contextBlocked = true;
              await contextGate;
            }
            return { pet: { id: 'one', name: 'One' } };
          },
        } : {}),
        capabilities: [], toolkitInventory: new HostToolkitInventoryStore(), checkpointer, sessionStatePath: runtimeConfig.tuiSessionPath,
        graphService: graph.createGraphService(),
      });
      const channel = createChannelPlugin({ httpRoute: false });
      const http = decision === 'reject' || chained ? createStudioHttpPlugin({ authToken, port: 0 }) : undefined;
      const studio = await createStudioWithPets({ studioId: 'review-stop', plugins: http ? [channel, http] : [channel],
        onPreparedContextResolver: contextBridge.onPreparedContextResolver,
        storage: { kind: 'sqlite', path: join(root, 'channel.sqlite') },
        pets: [{ registration: { petId: 'one', name: 'One' }, dispatch: host.resident.dispatch, sessions: host.sessions }],
      });
      studio.subscribe(event => { events.push(event); });
      return { host, channel, studio, http };
    };
    let { host, channel, studio, http } = await open();
    const petMessages = async (id: string) => (await channel.service.readContext(me, id)).messages.filter(message => message.author.kind === 'pet');
    const isReminder = (message: Awaited<ReturnType<typeof petMessages>>[number]) =>
      message.externalRef?.startsWith(`head-reply:${message.replyTo}:review:`);
    const outputs = async (id: string) => (await petMessages(id)).filter(message => !isReminder(message));
    let transport: Awaited<ReturnType<typeof startResidentPetAgentSessionTransport>> | undefined;
    let socket: WebSocket | undefined;
    let detachHead: (() => void) | undefined;
    const headSignal = new AbortController();
    try {
      const id = (await createChannelWithPets(studio!, channel.service, me, { title: 'Goal', pets: ['one'] })).channel.channelId;
      const ask = async (body: string, replyTo?: string) => {
        const { message } = await channel.sendMessage(id, { body, ...(replyTo ? { replyTo } : {}), mentions: [{ participantId: 'pet:one' }] }, me);
        const previous = await channel.service.getSession(id, 'one');
        const binding = previous ?? await channel.service.reserveSession(id, 'one', () => 'one:11111111');
        const original = replyTo ? await channel.service.getMessage(id, replyTo) : undefined;
        const receipt = await studio.dispatch({ petId: 'one', request: channelDispatchInput(message, original),
          origin: { namespace: 'channel', id: message.messageId },
          session: { id: binding.sessionId, ...(!binding.registered ? { create: true } : {}) }, scope: { namespace: 'channel', id } });
        if (!binding.registered) await channel.service.confirmSession(binding);
        return { ...receipt, messageId: message.messageId };
      };
      await ask('Which destination?');
      await waitFor(async () => (await outputs(id)).length === 1);
      const question = (await outputs(id))[0]!;
      if (http) {
        const registration = (await studio.pets.get('one'))!;
        detachHead = attachPetHead({
          pet: registration, channel: channel.head,
          // User dispatches are scripted here; no model decision should be
          // needed for a real pending-review lifecycle event to reach Channel.
          subscribe: () => () => {},
          readExecution: target => host.resident.dispatch.readExecution(target),
          onDispatchLifecycle: listener => host.resident.dispatch.onDispatchLifecycle(listener),
          resolveModel: () => assert.fail('A review reminder must not use a model'),
        }, headSignal.signal);
      }
      const waiting = await ask('Inspect and report.');
      const binding = (await channel.service.getSession(id, 'one'))!;
      const target = { sessionId: binding.sessionId, scope: { namespace: 'channel', id } };
      await waitFor(() => events.some(event => event.type === 'dispatch.waiting' && event.payload.dispatchId === waiting!.dispatchId));
      assert.equal((await outputs(id)).length, 1, 'a wait is not a resident delivery');
      if (http) {
        await waitFor(async () => (await petMessages(id)).some(isReminder));
        const reminders = (await petMessages(id)).filter(isReminder);
        assert.equal(reminders.length, 1);
        assert.equal(reminders[0]?.replyTo, waiting.messageId);
        assert.deepEqual(reminders[0]?.mentions, []);
        assert.ok(!reminders[0]?.body.includes('Authorize?'), 'review details stay in the Session');
      }
      const queueFollowups = async () => {
        await ask('Continue with different constraints.');
        await ask('Use staging.', question.messageId);
        await waitFor(() => host.resident.dispatch.getQueueSnapshot().queuedDispatches === 2);
      };
      // The ordinary queue is process-local. Submit that work to the Host
      // that will execute it, independently of the durable review.
      if (!restart) await queueFollowups();
      assert.deepEqual(graph.counts(), [2, 1, 0, 0]);
      if (!http) {
        await host.interaction.request({ type: 'session.resume', requestId: 'select', sessionId: binding.sessionId });
      }
      const snapshot = await host.interaction.snapshot();
      if (snapshot.type !== 'session.snapshot.result') throw Error('snapshot');
      const activeSessionId = snapshot.snapshot.session.sessionId;
      if (http) assert.notEqual(activeSessionId, binding.sessionId);
      const pending = (await host.sessions.snapshot(binding.sessionId)).session.pendingInterrupt;
      assert.ok(pending);
      let reconnectedMessages: AgentServerMessage[] | undefined;
      if (http) {
        const endpoint = () => {
          const address = http?.address();
          assert.ok(address);
          return `http://127.0.0.1:${address.port}`;
        };
        const received = new Map<string, string | undefined>();
        const detach = await host.sessions.observe(binding.sessionId, message => {
          if (message.type === 'event' && message.event.type === 'run.started' && message.event.requestId === 'setup') {
            failSetup = true;
          }
          if (message.type === 'event' && message.event.type === 'run.started' && message.event.requestId === 'preflight') {
            graph.failNextRead();
          }
          if (message.type === 'event' && message.event.type === 'error') {
            received.set(message.event.requestId, message.event.code);
          }
        });
        try {
          const submit = (requestId: string, selectedOptionId: string, interruptId = pending.interruptId,
            interactionId = pending.payload.interactions[0]!.interactionId, legacyApp = false) =>
            fetch(`${endpoint()}${legacyApp ? '/pet-sessions/review' : '/dispatch'}`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...(legacyApp ? {} : { kind: 'review' }),
                petId: 'one', sessionId: binding.sessionId, requestId, interruptId,
                value: { decisions: [{ interactionId, selectedOptionId }] },
              }),
            });
          assert.equal((await submit('closed', 'reject', 'closed')).status, 409);
          assert.equal((await submit('invalid-option', 'no-such-option')).status, 409);
          assert.equal(received.has('invalid-option'), false);
          assert.equal((await host.sessions.snapshot(binding.sessionId)).session.pendingInterrupt?.interruptId, pending.interruptId);
          assert.equal((await outputs(id)).length, 1);
          if (chained) {
            const answerDispatch = (requestId: string) => {
              const running = events.find(event => event.type === 'dispatch.running' && event.payload.requestId === requestId);
              assert.ok(running?.payload.dispatchId && running.payload.resumesDispatchId === waiting.dispatchId);
              return running.payload.dispatchId;
            };
            const getStudioSnapshot = () => readStudioSnapshot(endpoint(), authToken, binding.sessionId);
            assert.equal((await getStudioSnapshot()).reviewDispatchReceipt, undefined);
            if (!restart) {
              assert.equal((await submit('setup', 'approve')).status, 202);
              await waitFor(() => received.has('setup') && !host.resident.dispatch.getQueueSnapshot().queuedConversations);
              const retry = await getStudioSnapshot();
              assert.deepEqual(retry.reviewDispatchReceipt, { dispatchId: answerDispatch('setup'),
                requestId: 'setup', interruptId: pending.interruptId, status: 'retryable' });
              assert.equal(retry.session.pendingInterrupt?.interruptId, pending.interruptId);
              assert.equal((await submit('setup', 'approve')).status, 409);
              assert.equal(graph.toolRuns, 0);
              assert.equal((await submit('preflight', 'approve')).status, 202);
              await waitFor(() => received.has('preflight') && !host.resident.dispatch.getQueueSnapshot().queuedConversations);
              const beforeCommand = await getStudioSnapshot();
              assert.deepEqual(beforeCommand.reviewDispatchReceipt, { dispatchId: answerDispatch('preflight'),
                requestId: 'preflight', interruptId: pending.interruptId, status: 'retryable' });
              assert.equal(beforeCommand.session.pendingInterrupt?.interruptId, pending.interruptId);
              assert.equal(graph.toolRuns, 0);
            }
            const typed = await submit('first', 'approve');
            assert.equal(typed.status, 202);
            assert.deepEqual(await typed.json(), { requestId: 'first' });
            await waitFor(() => pauses.size === 2 && !host.resident.dispatch.getQueueSnapshot().queuedConversations);
            const second = await getStudioSnapshot();
            assert.deepEqual(second.reviewDispatchReceipt, { dispatchId: answerDispatch('first'),
              requestId: 'first', interruptId: pending.interruptId, status: 'consumed' });
            assert.ok(second.session.pendingInterrupt);
            assert.notEqual(second.session.pendingInterrupt.interruptId, pending.interruptId);
            assert.ok(pauses.get(pending.interruptId)?.runId);
            assert.deepEqual(pauses.get(second.session.pendingInterrupt.interruptId), pauses.get(pending.interruptId));
            assert.equal(graph.toolRuns, 1);
            if (restart) {
              headSignal.abort();
              detachHead?.();
              detachHead = undefined;
              await host.close();
              await studio.shutdown();
              ({ host, channel, studio, http } = await open());
              const restored = await getStudioSnapshot();
              assert.deepEqual(restored.reviewDispatchReceipt, second.reviewDispatchReceipt);
              assert.deepEqual(restored.session.pendingInterrupt, second.session.pendingInterrupt);
              assert.deepEqual(pauses.get(restored.session.pendingInterrupt!.interruptId), pauses.get(pending.interruptId));
              assert.equal(graph.toolRuns, 1);
              await queueFollowups();
            }
            assert.equal((await submit('old', 'approve')).status, 409);
            // The legacy App URL shares the same admission fence and continuation.
            assert.equal((await submit('old-app', 'approve', undefined, undefined, true)).status, 409);
            const legacy = await submit('second', 'approve', second.session.pendingInterrupt.interruptId,
              second.session.pendingInterrupt.payload.interactions[0]!.interactionId, true);
            assert.equal(legacy.status, 202);
            assert.deepEqual(await legacy.json(), { requestId: 'second' });
          } else {
            const accepted = await submit('decline', 'reject');
            assert.equal(accepted.status, 202);
            assert.deepEqual(await accepted.json(), { requestId: 'decline' });
          }
        } finally { detach(); }
      } else if (decision === 'disconnect after acceptance') {
        let disconnected = false;
        transport = await startResidentPetAgentSessionTransport(0, new Map([['one', {
          ...host.interaction,
          async disconnect(peer) {
            await host.interaction.disconnect(peer);
            disconnected = true;
          },
        }]]), { authToken, log: () => undefined });
        const connectSocket = async () => {
          const ws = socket = new WebSocket(`ws://127.0.0.1:${transport!.port}/agent-session/pets/one`, {
            headers: { Authorization: `Bearer ${authToken}` },
          });
          const messages: AgentServerMessage[] = [];
          ws.on('message', data => { messages.push(JSON.parse(data.toString())); });
          await once(ws, 'open');
          return { ws, messages };
        };
        const detach = host.interaction.subscribe(message => {
          if (message.type === 'event' && message.event.type === 'run.started' && message.event.requestId === 'decline') {
            holdContext = true;
          }
        });
        try {
          const original = await connectSocket();
          original.ws.send(JSON.stringify({ type: 'interrupt.resume', requestId: 'decline', interruptId: pending.interruptId,
            value: { decisions: [{ interactionId: 'tool-review:reviewed_action:reviewed-action', selectedOptionId: 'reject' }] },
          }));
          await waitFor(() => contextBlocked && original.messages.some(message =>
            message.type === 'event' && message.event.type === 'run.started' && message.event.requestId === 'decline'));
          const closed = once(original.ws, 'close');
          original.ws.close();
          await closed;
          await waitFor(() => disconnected);
          const reconnected = await connectSocket();
          reconnectedMessages = reconnected.messages;
          reconnected.ws.send(JSON.stringify({ type: 'session.snapshot.get', requestId: 'reconnect' }));
          await waitFor(() => reconnected.messages.some(message =>
            message.type === 'session.snapshot.result' && message.requestId === 'reconnect'));
          const current = reconnected.messages.find(message =>
            message.type === 'session.snapshot.result' && message.requestId === 'reconnect');
          if (current?.type !== 'session.snapshot.result') throw new Error('missing reconnect snapshot');
          assert.equal(current.snapshot.session.activeRun?.requestId, 'decline');
          assert.equal(current.snapshot.session.pendingInterrupt, null);
          const studioRead = await host.sessions.snapshot(binding.sessionId);
          assert.equal(studioRead.reviewDispatchReceipt?.status, 'admitted');
          assert.ok(studioRead.reviewDispatchReceipt.dispatchId);
          const native = await fetch(`http://127.0.0.1:${transport.port}/agent-session/pets/one/snapshot`, {
            headers: { Authorization: `Bearer ${authToken}` },
          });
          assert.equal(native.status, 200);
          for (const frame of [current, await native.json()]) {
            assert.equal(frame.snapshot.session.sessionId, binding.sessionId);
            assert.equal('reviewDispatchReceipt' in frame || 'reviewDispatchReceipt' in frame.snapshot
              || 'reviewDispatchReceipt' in frame.snapshot.session, false);
          }
          const execution = host.resident.dispatch.readExecution(target);
          assert.equal(execution.queued.length, 2);
          assert.equal(execution.active?.sourceMessageId, waiting.messageId);
          assert.equal(execution.active?.origin, undefined);
        } finally {
          detach();
          releaseContext();
        }
      } else {
        await host.interaction.request({ type: 'interrupt.resume', requestId: 'decline', interruptId: pending.interruptId,
          value: { action: 'cancel' },
        });
      }
      await waitFor(async () => (await outputs(id)).length === 4 && host.resident.dispatch.getQueueSnapshot().queuedDispatches === 0);
      if (reconnectedMessages) {
        const completed = (message: AgentServerMessage) => message.type === 'event'
          && message.event.type === 'message.completed' && message.event.requestId === 'decline';
        await waitFor(() => reconnectedMessages!.some(completed));
        assert.equal(reconnectedMessages.filter(completed).length, 1);
        assert.doesNotMatch(JSON.stringify(reconnectedMessages),
          /"(dispatchId|resumesDispatchId|reviewDispatchReceipt|reviewSubmission|pendingDispatch|runOrigin|studioReviews)":|"scope":\{"namespace":"channel"/);
      }
      assert.deepEqual(graph.counts(), chained ? [4, 4, 2, 1] : [4, 3, 0, 0]);
      assert.equal((await channel.service.getSession(id, 'one'))?.sessionId, binding.sessionId);
      // The review answer reports through its own lifecycle before queued work runs.
      const replyOf = (externalRef?: string) => events.find(event => event.type === 'dispatch.message' && event.payload.message.messageId === externalRef)?.payload;
      const answer = replyOf((await outputs(id))[1]!.externalRef);
      assert.ok(answer?.dispatchId && answer.dispatchId !== waiting!.dispatchId);
      if (chained) {
        const pause = events.find(event => event.type === 'dispatch.waiting' &&
          event.payload.resumesDispatchId === waiting.dispatchId)?.payload;
        assert.ok(pause?.dispatchId && pause.dispatchId !== waiting.dispatchId);
        assert.equal(answer.resumesDispatchId, pause.dispatchId);
        assert.equal(events.filter(event => event.type === 'dispatch.message' && event.payload.resumesDispatchId).length, 1);
        const last = (await host.sessions.snapshot(binding.sessionId)).reviewDispatchReceipt;
        assert.deepEqual(last, { dispatchId: answer.dispatchId, requestId: 'second',
          interruptId: pause.pendingInterrupt.interruptId, status: 'consumed' });
      } else assert.equal(answer.resumesDispatchId, waiting.dispatchId);
      assert.equal(answer.sessionId, binding.sessionId);
      assert.ok(events.some(event => event.type === 'dispatch.completed' && event.payload.dispatchId === answer.dispatchId));
      const completedAnswer = host.resident.dispatch.readExecution(target).recent.find(item => item.dispatchId === answer.dispatchId);
      assert.equal(completedAnswer?.sourceMessageId, waiting.messageId);
      assert.equal(completedAnswer?.origin, undefined);
      assert.ok((await outputs(id))[2]!.body.includes('Continue with different constraints.'));
      assert.ok((await outputs(id))[3]!.body.includes('Use staging.'));
      const completed = await host.interaction.snapshot();
      if (completed.type !== 'session.snapshot.result') throw Error('snapshot');
      assert.equal(completed.snapshot.session.sessionId, activeSessionId);
      assert.equal((await host.sessions.snapshot(binding.sessionId)).session.pendingInterrupt, null);
    } finally {
      headSignal.abort();
      detachHead?.();
      socket?.terminate();
      transport?.close();
      await transport?.closed;
      await host.close();
      await studio.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });
}
