import { channelDispatchInput } from '../../support/channelDispatchInput';
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { parseAgentSessionSnapshot, type AgentServerMessage } from '@pinpawo/agent-session';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from '@langchain/langgraph';
import { AIMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { FakeToolCallingModel } from 'langchain';
import { z } from 'zod';
import { buildOrchestratorRunInput, buildReviewSpec, compileAgentRegistry, createOrchestratorGraph,
  defineInstructionDocument, readPendingInterrupt, type AgentModels } from '@pinpawo/pet-agent';
import { withScriptedDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { attachPetHead } from '../../../packages/studio/src/host/petHead';
import { createChannelPlugin } from '@pinpawo-plugin/channel';
import { createStudioHttpPlugin } from '@pinpawo-plugin/studio-http';

import { buildHostRuntimeConfig, createResidentPetHost, FileSaver } from 'pinpawo/host-runtime';
import { createTestModelProfiles } from '../../../services/host/src/testing/modelProfiles';
import { HostToolkitInventoryStore } from '../../../services/host/src/toolkits/toolkitInventory';
import type { AgentChannelSetup } from '../../../services/host/src/agent/agentChannel';
import type { InterruptResume } from '../../../services/host/src/agent/agentGraphService';
import { createChannelWithPets, createStudioWithPets } from '../../../tests/support/livePets';
import { createInvocationContextBridge } from './invocationContextBridge';
import { startResidentPetAgentSessionTransport } from '../../../services/host/src/wire/agentSessionRoute';

/** The local Host token's Studio client, as a Channel member. */
const me = { kind: 'human' as const, id: 'local' };

async function waitFor(done: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 1000; i++) { if (await done()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error('Timed out waiting for review/dispatch completion.');
}

async function readStudioSnapshotFrame(url: string, headers: Record<string, string>) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const reader = response.body!.getReader();
  let data = '';
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Missing Studio Session snapshot.');
      data += decoder.decode(value, { stream: true });
      const frame = data.match(/event: agent\.session\ndata: ([^\n]+)\n\n/);
      if (frame) return JSON.parse(frame[1]!);
    }
  } finally {
    await reader.cancel();
  }
}

for (const decision of ['reject', 'cancel', 'disconnect after acceptance', 'setup failure then two approvals'] as const) {
  test(`Channel review ${decision} releases queued messages and replyTo on the same binding`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'channel-review-stop-'));
    const runtimeConfig = buildHostRuntimeConfig(join(root, 'one'));
    const checkpointer = new FileSaver(runtimeConfig.checkpointPath);
    const chained = decision === 'setup failure then two approvals';
    const pauses = new Map<string, { runId: string; threadId?: string }>();
    let failSetup = false, failPreflight = false;
    let entryCalls = 0, supervisorCalls = 0, toolRuns = 0, finalizes = 0;
    const rawTool = tool(async () => { toolRuns++; return 'executed'; }, {
      name: 'reviewed_action', description: 'Review action.', schema: z.object({}),
    });
    const registry = compileAgentRegistry({
      toolkits: [{ name: 'local', description: 'Local.', tools: [{ tool: rawTool, review: {
        request: () => buildReviewSpec({ view: { kind: 'plain', body: 'Authorize?' }, options: [
          { id: 'approve', label: 'Approve', decision: { type: 'approve' } },
          { id: 'reject', label: 'Reject', decision: { type: 'reject', message: 'Do not execute.' } },
        ] }),
      } }] }],
      capabilities: [{ name: 'general', description: 'General.', uses: ['local'],
        instructions: defineInstructionDocument({ content: 'Inspect and report.' }),
        lifecycle: { finalize: () => { finalizes++; } },
      }],
    });
    const entry = { bindTools: () => ({ invoke: async () => {
      entryCalls++;
      if (entryCalls === 1) return new AIMessage('Which destination?');
      return new AIMessage({ content: '', tool_calls: [{ id: `entry-${entryCalls}`,
        name: entryCalls === 2 ? 'plan_request' : 'continue',
        args: entryCalls === 2 ? { goal: 'Inspect and report.' } : {},
      }] });
    } }) } as unknown as AgentModels['act'];
    const graph = createOrchestratorGraph({
      models: { act: entry, answer: entry, subagent: new FakeToolCallingModel({
        toolCalls: [
          [{ id: 'reviewed-action', name: 'reviewed_action', args: {} }],
          ...(chained ? [[{ id: 'second-action', name: 'reviewed_action', args: {} }], []] : []),
        ],
      }) }, checkpoint: checkpointer,
      runSupervisorRunner: withScriptedDelegation({ invoke: async (input) => {
        supervisorCalls++;
        if (supervisorCalls === 1) return { name: 'submit_work', args: { source: 'plan', tasks: [
          { capability: 'general', objective: 'Inspect.' }, { capability: 'general', objective: 'Report.' },
        ] } };
        assert.deepEqual(input.state.plan.map(item => item.objective), ['Inspect.', 'Report.']);
        return { reply: `Fresh input ${supervisorCalls}: ${input.userRequest}` };
      } }),
    });
    const config = (setup: AgentChannelSetup) => ({ configurable: { thread_id: setup.input.threadId, registry,
      reviewCapabilities: { humanReview: true, sessionAuthorization: false },
      globalReviewPolicy: { mode: 'require_authorization' },
    } });
    const graphService = {
      async readThreadState(setup: AgentChannelSetup) {
        if (failPreflight) {
          failPreflight = false;
          throw new Error('Read failed before Command.');
        }
        const snapshot = await graph.getState(config(setup));
        const pendingInterrupt = readPendingInterrupt(snapshot);
        if (pendingInterrupt) pauses.set(pendingInterrupt.interruptId, {
          runId: snapshot.values.runId, threadId: setup.input.threadId,
        });
        return { runId: snapshot.values.runId, messages: snapshot.values.messages ?? [], pendingInterrupt,
          acceptsResume: snapshot.next.length > 0, currentPlan: null };
      },
      stream(setup: AgentChannelSetup, resume?: InterruptResume) {
        const input = resume ? new Command({ resume: { [resume.interruptId]: resume.value } })
          : buildOrchestratorRunInput(setup.input.messages);
        if ('runId' in input) setup.runOrigin?.bind(input.runId);
        return graph.stream(input as Parameters<typeof graph.stream>[0],
          { ...config(setup), streamMode: ['updates', 'values', 'tools', 'custom', 'messages'], subgraphs: true });
      },
    };
    const contextBridge = createInvocationContextBridge();
    let holdContext = false;
    let contextBlocked = false;
    let releaseContext!: () => void;
    const contextGate = new Promise<void>(resolve => { releaseContext = resolve; });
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
      graphService: graphService as never,
    });
    const channel = createChannelPlugin({ httpRoute: false });
    const authToken = 'test-channel-review-token';
    const http = decision === 'reject' || chained ? createStudioHttpPlugin({ authToken, port: 0 }) : undefined;
    const studio = await createStudioWithPets({ studioId: 'review-stop', plugins: http ? [channel, http] : [channel],
      onPreparedContextResolver: contextBridge.onPreparedContextResolver,
      storage: { kind: 'sqlite', path: join(root, 'channel.sqlite') },
      pets: [{ registration: { petId: 'one', name: 'One' }, dispatch: host.resident.dispatch, sessions: host.sessions }],
    });
    const petMessages = async (id: string) => (await channel.service.readContext(me, id)).messages.filter(message => message.author.kind === 'pet');
    const isReminder = (message: Awaited<ReturnType<typeof petMessages>>[number]) =>
      message.externalRef?.startsWith(`head-reply:${message.replyTo}:review:`);
    const outputs = async (id: string) => (await petMessages(id)).filter(message => !isReminder(message));
    const events: Array<{ type: string; payload?: any }> = [];
    studio.subscribe(event => { events.push(event); });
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
      await ask('Continue with different constraints.');
      await ask('Use staging.', question.messageId);
      await waitFor(() => host.resident.dispatch.getQueueSnapshot().queuedDispatches === 2);
      assert.deepEqual([entryCalls, supervisorCalls, toolRuns, finalizes], [2, 1, 0, 0]);
      if (!http) {
        await host.interaction.request({ type: 'session.resume', requestId: 'select', sessionId: binding.sessionId });
      }
      const snapshot = await host.interaction.snapshot();
      if (snapshot.type !== 'session.snapshot.result') throw Error('snapshot');
      const activeSessionId = snapshot.snapshot.session.sessionId;
      if (http) assert.notEqual(activeSessionId, binding.sessionId);
      const pending = (await host.sessions.snapshot(binding.sessionId)).session.pendingInterrupt;
      assert.ok(pending);
      if (http) {
        const address = http.address();
        assert.ok(address);
        const received = new Map<string, string | undefined>();
        const detach = await host.sessions.observe(binding.sessionId, message => {
          if (message.type === 'event' && message.event.type === 'run.started' && message.event.requestId === 'setup') {
            failSetup = true;
          }
          if (message.type === 'event' && message.event.type === 'run.started' && message.event.requestId === 'preflight') {
            failPreflight = true;
          }
          if (message.type === 'event' && message.event.type === 'error') {
            received.set(message.event.requestId, message.event.code);
          }
        });
        try {
          const submit = (requestId: string, selectedOptionId: string, interruptId = pending.interruptId,
            interactionId = pending.payload.interactions[0]!.interactionId, legacyApp = false) =>
            fetch(`http://127.0.0.1:${address.port}${legacyApp ? '/pet-sessions/review' : '/dispatch'}`, {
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
            const getStudioSnapshot = async () => {
              const url = (path: string) =>
                `http://127.0.0.1:${address.port}/pet-sessions/${path}?petId=one&sessionId=${encodeURIComponent(binding.sessionId)}`;
              const headers = { Authorization: `Bearer ${authToken}` };
              const response = await fetch(url('snapshot'), { headers });
              assert.equal(response.status, 200);
              const { petId, snapshot } = await response.json();
              assert.equal(petId, 'one');
              assert.equal(snapshot.session.sessionId, binding.sessionId);
              assert.equal('reviewSubmission' in snapshot.session || 'reviewDispatchReceipt' in snapshot.session, false);
              const frame = await readStudioSnapshotFrame(url('events'), headers);
              assert.deepEqual(Object.keys(frame).sort(), ['requestId', 'snapshot', 'type']);
              assert.equal(frame.type, 'session.snapshot.result');
              assert.deepEqual(frame.snapshot.reviewDispatchReceipt, snapshot.reviewDispatchReceipt);
              assert.deepEqual(frame.snapshot.session.pendingInterrupt, snapshot.session.pendingInterrupt);
              assert.equal('reviewDispatchReceipt' in frame.snapshot.session, false);
              // The generic protocol still parses the inner snapshot but does
              // not project the Studio-only sibling field.
              const generic = parseAgentSessionSnapshot(snapshot);
              assert.ok(generic && !('reviewDispatchReceipt' in generic));
              return snapshot;
            };
            assert.equal((await getStudioSnapshot()).reviewDispatchReceipt, undefined);
            assert.equal((await submit('setup', 'approve')).status, 202);
            await waitFor(() => received.has('setup') && !host.resident.dispatch.getQueueSnapshot().queuedConversations);
            const retry = await getStudioSnapshot();
            assert.deepEqual(retry.reviewDispatchReceipt, { dispatchId: answerDispatch('setup'),
              requestId: 'setup', interruptId: pending.interruptId, status: 'retryable' });
            assert.equal(retry.session.pendingInterrupt.interruptId, pending.interruptId);
            assert.equal((await submit('setup', 'approve')).status, 409);
            assert.equal(toolRuns, 0);
            assert.equal((await submit('preflight', 'approve')).status, 202);
            await waitFor(() => received.has('preflight') && !host.resident.dispatch.getQueueSnapshot().queuedConversations);
            const beforeCommand = await getStudioSnapshot();
            assert.deepEqual(beforeCommand.reviewDispatchReceipt, { dispatchId: answerDispatch('preflight'),
              requestId: 'preflight', interruptId: pending.interruptId, status: 'retryable' });
            assert.equal(beforeCommand.session.pendingInterrupt.interruptId, pending.interruptId);
            assert.equal(toolRuns, 0);
            assert.equal((await submit('first', 'approve')).status, 202);
            await waitFor(() => pauses.size === 2 && !host.resident.dispatch.getQueueSnapshot().queuedConversations);
            const second = await getStudioSnapshot();
            assert.deepEqual(second.reviewDispatchReceipt, { dispatchId: answerDispatch('first'),
              requestId: 'first', interruptId: pending.interruptId, status: 'consumed' });
            assert.notEqual(second.session.pendingInterrupt.interruptId, pending.interruptId);
            assert.ok(pauses.get(pending.interruptId)?.runId);
            assert.deepEqual(pauses.get(second.session.pendingInterrupt.interruptId), pauses.get(pending.interruptId));
            assert.equal(toolRuns, 1);
            assert.equal((await submit('old', 'approve')).status, 409);
            // The legacy App URL shares the same admission fence and continuation.
            assert.equal((await submit('old-app', 'approve', undefined, undefined, true)).status, 409);
            assert.equal((await submit('second', 'approve', second.session.pendingInterrupt.interruptId,
              second.session.pendingInterrupt.payload.interactions[0].interactionId, true)).status, 202);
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
      assert.deepEqual([entryCalls, supervisorCalls, toolRuns, finalizes], chained ? [4, 4, 2, 1] : [4, 3, 0, 0]);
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
