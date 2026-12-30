import { channelDispatchInput } from '../../support/channelDispatchInput';
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import type { AgentServerMessage } from '@pinpawo/agent-session';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { FakeToolCallingModel } from 'langchain';
import { z } from 'zod';
import { buildOrchestratorRunInput, buildReviewCommand, buildReviewSpec, compileAgentRegistry, createOrchestratorGraph,
  defineInstructionDocument, readPendingInterrupt, type AgentModels } from '@pinpawo/pet-agent';
import { queryAgentMessages } from '../../../packages/pet-agent/src/agent/messages';
import { withScriptedDelegation } from '../../../packages/pet-agent/src/agent/orchestrator/runSupervisor/testing';
import { attachPetHead, bindPetHeadChannel, createPetHead } from '../../../packages/studio/src/host/petHead';
import { createChannelPlugin } from '@pinpawo-plugin/channel';
import { createStudioHttpPlugin } from '@pinpawo-plugin/studio-http';

import { buildHostRuntimeConfig, FileSaver } from 'pinpawo/host-runtime';
import { createStudioPetHost } from '../../../packages/studio/src/dispatch/studioPetHost';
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

for (const outcome of ['interrupted', 'failed'] as const) {
  test(`Head stops a resumed scheduler task without a source message (Host outcome: ${outcome})`, { timeout: 15_000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'channel-exact-stop-'));
    const runtimeConfig = buildHostRuntimeConfig(root);
    const review = buildReviewSpec({ id: 'approval', view: { kind: 'plain', body: 'Approve?' },
      options: [{ id: 'approve', label: 'Approve', decision: { type: 'approve' } }] });
    const pending = { interruptId: 'review', payload: { kind: 'human_review' as const, reviews: [review] } };
    let waiting = false;
    let resumed: AbortSignal | undefined;
    let confirmAbort!: () => void;
    const settling = new Promise<void>(resolve => { confirmAbort = resolve; });
    let release!: () => void;
    const settlement = new Promise<void>(resolve => { release = resolve; });
    const turns: string[] = [];
    const host = await createStudioPetHost({
      petId: 'one', petName: 'One', runtimeConfig,
      modelProfiles: createTestModelProfiles(), capabilities: [], toolkitInventory: new HostToolkitInventoryStore(),
      toolAuthorizationMode: 'require_authorization', autoAuthorizationSafetyLevel: 'strict',
      checkpointer: new FileSaver(runtimeConfig.checkpointPath), sessionStatePath: runtimeConfig.tuiSessionPath,
      graphService: {
        readThreadState: async () => ({ messages: [], pendingInterrupt: waiting ? pending : null, currentPlan: null }),
        endRun: async () => {
          confirmAbort();
          await settlement;
          if (outcome === 'failed') throw new Error('Synthetic settlement failure');
          return null;
        },
      } as never,
      runAgentTurn: async ({ request, setup }) => {
        turns.push(request.kind === 'resume' ? 'resume' : request.message);
        if (turns.length === 1) {
          waiting = true;
          return { status: 'waiting', pendingInterrupt: pending };
        }
        if (request.kind === 'resume') {
          waiting = false;
          const signal = resumed = setup.input.signal!;
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          return { status: 'interrupted' };
        }
        return { status: 'completed', reply: 'done' };
      },
    });
    const channel = createChannelPlugin({ httpRoute: false });
    const dispatch = host.resident.dispatch;
    const events: string[] = [];
    dispatch.onDispatchLifecycle(event => events.push(event.dispatchId + ':' + event.state));
    const studio = await createStudioWithPets({
      studioId: 'exact-stop', storage: { kind: 'sqlite', path: ':memory:' },
      plugins: [channel, { name: 'member', toolkits: [], start: async ctx => { await ctx.clients.ensure({ clientId: me.id, label: 'Member' }); } }],
      pets: [{ registration: { petId: 'one', name: 'One' }, dispatch, sessions: host.sessions }],
    });
    t.after(async () => { release(); await host.close(); await studio.shutdown(); await rm(root, { recursive: true, force: true }); });
    const { channel: { channelId } } = await createChannelWithPets(studio, channel.service, me, { title: 'Team', pets: ['one'] });
    const original = await channel.run(channelId, 'one', 'Scheduled work', { kind: 'scheduler', id: 'schedule' });
    const { sessionId } = original;
    const target = { sessionId, scope: { namespace: 'channel', id: channelId }, dispatchId: original.invocationId };
    await waitFor(() => events.includes(original.invocationId + ':waiting') && !dispatch.getQueueSnapshot().activeOperation);
    const queued = await channel.run(channelId, 'one', 'Pending work', { kind: 'trigger', id: 'trigger' });
    await assert.rejects(dispatch.dispatch({ kind: 'stop', target }), { name: 'PetDispatchRefusedError' });
    assert.equal((await host.sessions.snapshot(sessionId)).session.pendingInterrupt?.interruptId, pending.interruptId);
    assert.equal(dispatch.getQueueSnapshot().queuedDispatches, 1);
    assert.equal(turns.length, 1);

    const answer = await studio.dispatch({ kind: 'review', petId: 'one', sessionId, requestId: 'native-answer',
      interruptId: pending.interruptId, value: { decisions: [{ interactionId: 'approval', selectedOptionId: 'approve' }] } });
    await waitFor(() => !!resumed);
    assert.equal(dispatch.readExecution(target).active?.dispatchId, answer.invocationId);
    await assert.rejects(dispatch.dispatch({ kind: 'stop', target }), { name: 'PetDispatchRefusedError' });
    assert.equal(resumed?.aborted, false);
    assert.equal(dispatch.getQueueSnapshot().queuedDispatches, 1);

    const directive = (await channel.sendMessage(channelId, { body: 'Stop the scheduled work.' }, me)).message;
    const call = (name: string, args = {}) => new AIMessage({ content: '', tool_calls: [{ id: 'call', name, args }] });
    const handle = createPetHead({
      pet: (await studio.pets.get('one'))!, channel: bindPetHeadChannel(channelId, channel.head, studio.subscribe),
      readExecution: dispatch.readExecution, chooseRoute: async () => call('pet_head_handle_message'),
      chooseResponse: async input => {
        assert.equal(input.canStop, true);
        assert.deepEqual(input.activeExecution, { kind: 'review-answer', messageId: undefined });
        return call('pet_head_stop_work');
      },
    });
    const nativeInput = host.interaction.request({ type: 'chat_request', requestId: 'native-input', message: 'Native conversation' });
    const stopping = handle(directive, new AbortController().signal);
    assert.equal(await Promise.race([stopping.then(() => 'returned'), settling.then(() => 'settling')]), 'settling');
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(resumed?.aborted, true);
    assert.equal(turns.length, 2);
    assert.ok(events.includes(queued.invocationId + ':superseded'));
    assert.equal(dispatch.getQueueSnapshot().queuedDispatches, 0);
    assert.equal(events.filter(event => event.endsWith(':queued')).length, 2);
    release();
    await Promise.all([stopping, nativeInput]);
    assert.equal(turns[1], 'resume');
    assert.ok(turns.includes('Native conversation'));
    assert.deepEqual(await channel.service.getMessage(channelId, directive.messageId), directive);
    assert.ok(events.includes(answer.invocationId + ':' + outcome));
    assert.equal(events.filter(event => event.endsWith(':queued')).length, 2);
    assert.equal(turns.length, 3);
    const replies = (await channel.service.readContext(me, channelId)).messages.filter(item => item.replyTo === directive.messageId);
    assert.deepEqual(replies.map(item => item.body), [outcome === 'failed' ? '未能确认原执行已停止。' : '原执行已中断。']);
  });
}

for (const decision of ['approve', 'approve twice', 'reject', 'stop', 'disconnect after acceptance'] as const) {
  test(`Channel review ${decision} releases queued messages and replyTo on the same binding`, async () => {
    const root = await mkdtemp(join(tmpdir(), 'channel-review-stop-'));
    const runtimeConfig = buildHostRuntimeConfig(join(root, 'one'));
    const checkpointer = new FileSaver(runtimeConfig.checkpointPath);
    const repeated = decision === 'approve twice';
    const resumed: Array<{ interruptId: string; runId: string }> = [];
    const started: string[] = [];
    let entryCalls = 0, supervisorCalls = 0, toolRuns = 0, completedDelegations = 0;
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
        toolCalls: [[{ id: 'reviewed-action', name: 'reviewed_action', args: {} }],
          ...(repeated ? [[{ id: 'second-action', name: 'reviewed_action', args: {} }]] : []), []],
      }) }, checkpoint: checkpointer,
      runSupervisorRunner: withScriptedDelegation({ invoke: async (input) => {
        supervisorCalls++;
        if (supervisorCalls === 1) return { name: 'update_plan', delegate: 0, args: { add: [
          { capability: 'general', objective: 'Inspect.' }, { capability: 'general', objective: 'Report.' },
        ] } };
        assert.deepEqual(input.workQueue.items.map(item => item.objective), ['Inspect.', 'Report.']);
        const query = queryAgentMessages(input.messages);
        assert.equal(query.goals('latest').select().messages[0].text, 'Inspect and report.');
        const request = query.main().select().messages.filter(HumanMessage.isInstance).at(-1)!;
        return { reply: `Fresh input ${supervisorCalls}: ${request.text}` };
      } }),
    });
    const config = (setup: AgentChannelSetup) => ({ configurable: { thread_id: setup.input.threadId, registry,
      onDelegationComplete: () => { completedDelegations++; },
      reviewCapabilities: { humanReview: true, sessionAuthorization: false },
      globalReviewPolicy: { mode: 'require_authorization' },
    } });
    const graphService = {
      async readThreadState(setup: AgentChannelSetup) {
        const snapshot = await graph.getState(config(setup));
        return { messages: snapshot.values.messages ?? [], pendingInterrupt: readPendingInterrupt(snapshot),
          currentPlan: null };
      },
      async endRun(setup: AgentChannelSetup) {
        await graph.endRun(config(setup));
        return null;
      },
      async settleAbortedRun(setup: AgentChannelSetup) {
        return readPendingInterrupt(await graph.getState(config(setup)));
      },
      async stream(setup: AgentChannelSetup, resume?: InterruptResume) {
        const input = resume ? undefined : buildOrchestratorRunInput(setup.input.messages);
        if (input) started.push(input.runId);
        const snapshot = resume && await graph.getState(config(setup));
        if (snapshot) resumed.push({ interruptId: resume.interruptId, runId: snapshot.values.runId });
        return graph.stream(snapshot ? buildReviewCommand(readPendingInterrupt(snapshot), resume)
          : input!, { ...config(setup), streamMode: ['updates', 'values', 'tools', 'custom', 'messages'], subgraphs: true });
      },
    };
    const contextBridge = createInvocationContextBridge();
    let holdContext = false;
    let contextBlocked = false;
    let releaseContext!: () => void;
    const contextGate = new Promise<void>(resolve => { releaseContext = resolve; });
    const host = await createStudioPetHost({ petId: 'one', petName: 'One', runtimeConfig,
      resolveInvocationContext: contextBridge.resolveInvocationContext,
      modelProfiles: createTestModelProfiles(), toolAuthorizationMode: 'require_authorization', autoAuthorizationSafetyLevel: 'strict',
      ...(decision === 'disconnect after acceptance' ? {
        loadContext: async () => {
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
    const http = repeated || decision === 'approve' || decision === 'reject' ? createStudioHttpPlugin({ authToken, port: 0 }) : undefined;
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
      let parentId = waiting.invocationId;
      const binding = (await channel.service.getSession(id, 'one'))!;
      const target = { sessionId: binding.sessionId, scope: { namespace: 'channel', id } };
      await waitFor(() => events.some(event => event.type === 'dispatch.waiting' && event.payload.invocationId === waiting!.invocationId));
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
      assert.deepEqual([entryCalls, supervisorCalls, toolRuns, completedDelegations], [2, 1, 0, 0]);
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
          if (message.type === 'event' && message.event.type === 'error') {
            received.set(message.event.requestId, message.event.code);
          }
        });
        try {
          const submit = (requestId: string, selectedOptionId: string, interruptId = pending.interruptId,
            action = 'reviewed-action', target = { petId: 'one', sessionId: binding.sessionId }) =>
            fetch(`http://127.0.0.1:${address.port}/dispatch`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${authToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ kind: 'review', ...target, requestId, interruptId,
                value: { decisions: [{ interactionId: `tool-review:reviewed_action:${action}`, selectedOptionId }] },
              }),
            });
          assert.equal((await submit('wrong-pet', 'approve', pending.interruptId, 'reviewed-action',
            { petId: 'unknown', sessionId: binding.sessionId })).status, 404);
          assert.equal((await submit('wrong-session', 'approve', pending.interruptId, 'reviewed-action',
            { petId: 'one', sessionId: activeSessionId })).status, 409);
          assert.equal((await submit('closed', 'reject', 'closed')).status, 409);
          assert.equal((await submit('invalid-option', 'no-such-option')).status, 409);
          assert.equal(received.has('invalid-option'), false);
          assert.equal(events.some(event => event.payload?.resumesInvocationId), false);
          assert.deepEqual(resumed, []);
          assert.equal(toolRuns, 0);
          assert.equal((await host.sessions.snapshot(binding.sessionId)).session.pendingInterrupt?.interruptId, pending.interruptId);
          assert.equal((await outputs(id)).length, 1);
          const accepted = await submit('answer', repeated ? 'approve' : decision);
          assert.equal(accepted.status, 202);
          assert.deepEqual(await accepted.json(), { requestId: 'answer' });
          if (repeated) {
            const secondWait = () => events.find(event => event.type === 'dispatch.waiting' &&
              event.payload.resumesInvocationId === waiting.invocationId);
            await waitFor(() => !!secondWait() && host.resident.dispatch.getQueueSnapshot().queuedConversations === 0);
            parentId = secondWait()!.payload.invocationId;
            assert.ok(parentId && parentId !== waiting.invocationId);
            const next = (await host.sessions.snapshot(binding.sessionId)).session.pendingInterrupt;
            assert.ok(next && next.interruptId !== pending.interruptId);
            assert.equal((await outputs(id)).length, 1);
            assert.equal((await submit('stale', 'approve')).status, 409);
            const second = await submit('again', 'approve', next.interruptId, 'second-action');
            assert.equal(second.status, 202);
            assert.deepEqual(await second.json(), { requestId: 'again' });
            assert.ok(started[1]);
            await waitFor(() => resumed.length === 2);
            assert.deepEqual(resumed, [pending, next].map(item => ({ interruptId: item.interruptId, runId: started[1] })));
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
          value: { action: 'stop' },
        });
      }
      const stopped = decision === 'stop';
      await waitFor(async () => (await outputs(id)).length === (stopped ? 3 : 4)
        && host.resident.dispatch.getQueueSnapshot().queuedDispatches === 0);
      assert.deepEqual([entryCalls, supervisorCalls, toolRuns, completedDelegations],
        stopped ? [4, 3, 0, 0] : [4, 4, repeated ? 2 : decision === 'approve' ? 1 : 0, 1]);
      assert.equal((await channel.service.getSession(id, 'one'))?.sessionId, binding.sessionId);
      // The review answer reports through its own lifecycle before queued work runs.
      const answerEvents = events.filter(event => event.payload?.resumesInvocationId === parentId);
      const answer = answerEvents.find(event => event.type === (stopped ? 'dispatch.interrupted' : 'dispatch.message'))?.payload;
      assert.ok(answer?.invocationId && answer.invocationId !== waiting!.invocationId);
      assert.equal(answer.resumesInvocationId, parentId);
      assert.notEqual(answer.invocationId, parentId);
      if (repeated) {
        const segments = events.filter(event => event.type === 'dispatch.running' && event.payload.resumesInvocationId);
        assert.deepEqual(segments.map(({ payload }) => [
          payload.requestId, payload.invocationId, payload.resumesInvocationId, payload.sessionId, payload.scope,
        ]), [
          ['answer', parentId, waiting.invocationId, binding.sessionId, target.scope],
          ['again', answer.invocationId, parentId, binding.sessionId, target.scope],
        ]);
      }
      const published = await outputs(id);
      if (stopped) {
        assert.deepEqual(resumed, []);
        assert.deepEqual(answerEvents.map(event => event.type), ['dispatch.running', 'dispatch.interrupted']);
      } else {
        assert.equal(published[1]!.externalRef, answer.message.messageId);
        assert.equal(published.filter(message => message.externalRef === answer.message.messageId).length, 1);
        assert.ok(events.some(event => event.type === 'dispatch.completed' && event.payload.invocationId === answer.invocationId));
      }
      assert.equal(answer.sessionId, binding.sessionId);
      const completedAnswer = host.resident.dispatch.readExecution(target).recent.find(item => item.dispatchId === answer.invocationId);
      assert.equal(completedAnswer?.sourceMessageId, waiting.messageId);
      assert.equal(completedAnswer?.origin, undefined);
      assert.ok(published.at(-2)!.body.includes('Continue with different constraints.'));
      assert.ok(published.at(-1)!.body.includes('Use staging.'));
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
