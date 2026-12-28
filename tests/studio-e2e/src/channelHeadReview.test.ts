import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AIMessage, type BaseMessage } from '@langchain/core/messages';
import { Annotation, Command, END, interrupt, START, StateGraph } from '@langchain/langgraph';
import { buildReviewCommand, buildReviewSpec, buildStandardReviewOptions, readPendingInterrupt } from '@pinpawo/pet-agent';
import { createChannelPlugin, type ChannelMessage } from '@pinpawo-plugin/channel';
import { createStudioHttpPlugin } from '@pinpawo-plugin/studio-http';
import type { StudioClients, StudioModelEndpoint } from '@pinpawo/studio-core';
import { buildHostRuntimeConfig, FileSaver } from 'pinpawo/host-runtime';
import { createStudioPetHost } from '../../../packages/studio/src/dispatch/studioPetHost';
import { attachPetHead } from '../../../packages/studio/src/host/petHead';
import type { AgentChannelSetup } from '../../../services/host/src/agent/agentChannel';
import type { InterruptResume } from '../../../services/host/src/agent/agentGraphService';
import { createTestModelProfiles } from '../../../services/host/src/testing/modelProfiles';
import { HostToolkitInventoryStore } from '../../../services/host/src/toolkits/toolkitInventory';
import { createChannelWithPets, createStudioWithPets } from '../../support/livePets';
import { createInvocationContextBridge } from './invocationContextBridge';

async function until(done: () => boolean) {
  for (let i = 0; i < 1000; i++) {
    if (done()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for Channel delivery.');
}

const call = (name: string, args = {}) => ({ id: name, name, args });
const decide = (selectedOptionId: string) => call('pet_head_review', { selectedOptionId });

test('HTTP Channel replies bind the original author and exact wait across two real Host resumes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'channel-head-review-'));
  const runtimeConfig = buildHostRuntimeConfig(root);
  const checkpointer = new FileSaver(runtimeConfig.checkpointPath);
  const starts: string[] = [];
  const resumes: { runId: string; interruptId: string }[] = [];
  const decisions: string[] = [];
  const executions: string[] = [];
  const State = Annotation.Root({ messages: Annotation<BaseMessage[]>(), runId: Annotation<string>() });
  const step = (id: string) => () => {
    const answer = interrupt({ kind: 'review', review: buildReviewSpec({
      id, view: { kind: 'plain', title: 'Synthetic action', body: 'private-action-arguments' },
      options: buildStandardReviewOptions({ authorize: true }),
    }) });
    const [{ selectedOptionId }] = answer.decisions;
    decisions.push(selectedOptionId);
    if (selectedOptionId === 'approve') executions.push(id);
    return { messages: [new AIMessage('Synthetic result')] };
  };
  const graph = new StateGraph(State).addNode('first', step('private-first')).addNode('second', step('private-second'))
    .addEdge(START, 'first').addEdge('first', 'second').addEdge('second', END).compile({ checkpointer });
  const config = (setup: AgentChannelSetup) => ({ configurable: { thread_id: setup.input.threadId } });
  const bridge = createInvocationContextBridge();
  const host = await createStudioPetHost({
    petId: 'one', petName: 'One', runtimeConfig, checkpointer, sessionStatePath: runtimeConfig.tuiSessionPath,
    modelProfiles: createTestModelProfiles(), capabilities: [], toolkitInventory: new HostToolkitInventoryStore(),
    toolAuthorizationMode: 'require_authorization', autoAuthorizationSafetyLevel: 'strict',
    resolveInvocationContext: bridge.resolveInvocationContext,
    graphService: {
      async readThreadState(setup: AgentChannelSetup) {
        const snapshot = await graph.getState(config(setup));
        return { messages: snapshot.values.messages ?? [], pendingInterrupt: readPendingInterrupt(snapshot),
          currentPlan: null };
      },
      async stream(setup: AgentChannelSetup, resume?: InterruptResume) {
        const snapshot = resume && await graph.getState(config(setup));
        if (snapshot) resumes.push({ interruptId: resume.interruptId, runId: snapshot.values.runId });
        else starts.push(`run-${starts.length}`);
        return graph.stream(snapshot ? new Command({ resume: buildReviewCommand(readPendingInterrupt(snapshot), resume).resume })
          : { messages: setup.input.messages, runId: starts.at(-1)! },
        { ...config(setup), streamMode: ['updates', 'values', 'tools', 'custom', 'messages'], subgraphs: true });
      },
    } as never,
  });
  const channel = createChannelPlugin();
  const me = { kind: 'human' as const, id: 'custom-operator' };
  const guest = { kind: 'human' as const, id: 'guest' };
  const authToken = 'synthetic-studio';
  const http = createStudioHttpPlugin({ authToken, port: 0, localClientId: me.id });
  const dispatch = host.resident.dispatch;
  const commands: string[] = [];
  const seen: ChannelMessage[] = [];
  const snapshotCalls: string[] = [];
  let clients!: StudioClients;
  const studio = await createStudioWithPets({ studioId: 'head-review', storage: { kind: 'sqlite', path: ':memory:' },
    plugins: [channel, http, { name: 'fixture', toolkits: [], start: ctx => { clients = ctx.clients; } }],
    onPreparedContextResolver: bridge.onPreparedContextResolver,
    pets: ['one', 'two'].map(petId => ({
      registration: { petId, name: petId },
      dispatch: { ...dispatch, dispatch: async command => { commands.push(command.kind); await dispatch.dispatch(command); },
        onDispatchLifecycle: petId === 'one' ? dispatch.onDispatchLifecycle : () => () => {} },
      sessions: { ...host.sessions, snapshot: async (...args) => {
        snapshotCalls.push(petId);
        return host.sessions.snapshot(...args);
      } },
    })),
  });
  const controller = new AbortController();
  const detach: Array<() => void> = [];
  t.after(async () => {
    controller.abort();
    for (const close of detach) close();
    await studio.shutdown();
    await host.close();
    await rm(root, { recursive: true, force: true });
  });
  const sameId = (await clients.addKey(me.id)).key;
  const other = (await clients.create({ clientId: guest.id, label: 'Guest' })).key;
  const { channel: { channelId } } = await createChannelWithPets(studio, channel.service, me, { title: 'Test', pets: ['one', 'two'] });
  await channel.service.addMember(me, channelId, guest);
  const delivered = new Set<string>();
  const calls: { petId: string; tools: string[]; data: unknown }[] = [];
  let output = [call('pet_head_submit_work')];
  let duringDecision: (() => Promise<void>) | undefined;
  channel.service.subscribe(event => { if (event.type === 'channel.message.created') seen.push(event.payload); });
  for (const petId of ['one', 'two']) {
    const endpoint = { createChatModel: () => ({
      bindTools: (tools: { name: string }[]) => ({ invoke: async (messages: [string, string][]) => {
        const names = tools.map(tool => tool.name);
        calls.push({ petId, tools: names, data: JSON.parse(messages[1]![1]) });
        if (names.includes('pet_head_ignore')) return new AIMessage({ content: '', tool_calls: [call('pet_head_ignore')] });
        await duringDecision?.();
        return new AIMessage({ content: '', tool_calls: output });
      } }),
    }) } as unknown as StudioModelEndpoint;
    detach.push(attachPetHead({
      pet: (await studio.pets.get(petId))!, channel: channel.head,
      subscribe: (handler, filter) => studio.subscribe(async event => {
        await handler(event);
        if (event.type === 'channel.message.created') delivered.add(petId + (event.payload as ChannelMessage).messageId);
      }, filter),
      readExecution: dispatch.readExecution, onDispatchLifecycle: petId === 'one' ? dispatch.onDispatchLifecycle : () => () => {},
      resolveModel: () => endpoint,
    }, controller.signal));
  }
  const base = `http://127.0.0.1:${http.address()!.port}`;
  const request = (path: string, token: string, body?: unknown) => fetch(base + path, {
    method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  async function send(body: string, replyTo?: string, token = authToken, mention?: string) {
    const result = await request('/channels/messages', token, { channelId, body, replyTo,
      ...(mention ? { mentions: [{ participantId: 'pet:' + mention }] } : {}) });
    assert.equal(result.status, 201);
    const message = await result.json() as ChannelMessage;
    await until(() => delivered.has('one' + message.messageId) && delivered.has('two' + message.messageId));
    return message;
  }
  const source = await send('Start the synthetic task.', undefined, authToken, 'one');
  const reminders = () => seen.filter(m => m.author.kind === 'pet' && m.replyTo === source.messageId);
  await until(() => reminders().length === 1 && !dispatch.getQueueSnapshot().activeOperation);
  const first = reminders()[0]!;
  const { sessionId } = (await channel.service.getSession(channelId, 'one'))!;
  const pending = async () => (await host.sessions.snapshot(sessionId)).session.pendingInterrupt;
  const original = (await pending())!;
  assert.ok(original);
  calls.length = 0;
  output = [decide('approve')];
  await send('允许');
  assert.ok(calls.every(c => !c.tools.includes('pet_head_review')));
  calls.length = 0;
  assert.equal((await request('/channels/messages', other, { channelId, body: '允许', replyTo: first.messageId,
    authority: { kind: 'studio' } })).status, 400);
  for (const token of [other, sameId]) {
    assert.equal((await request(`/pet-sessions/snapshot?petId=one&sessionId=${sessionId}`, token)).status, 403);
    assert.equal((await request('/dispatch', token, { kind: 'review' })).status, 403);
    await send('允许', first.messageId, token, 'one');
  }
  await send('允许', first.messageId, authToken, 'two');
  const forged = await channel.service.postMessage({ kind: 'pet', id: 'one' }, channelId,
    { body: first.body, replyTo: source.messageId }, { externalRef: `head-reply:${source.messageId}:review:forged` });
  await send('允许', forged.message.messageId);
  assert.deepEqual(snapshotCalls, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(commands, ['work']);

  for (output of [[call('pet_head_respond', { reply: 'private-untrusted-model-output' })],
    [decide('approve-and-authorize-thread')], [decide('respond')], [decide('approve'), call('pet_head_stop_work')],
    [decide('approve'), call('pet_head_submit_work', { replacePending: true })],
    [call('pet_head_review', { selectedOptionId: 'approve', interruptId: 'injected' })]]) {
    await send('要做什么？', first.messageId);
    assert.deepEqual(calls.pop(), { petId: 'one', tools: ['pet_head_review', 'pet_head_respond'],
      data: { reply: '要做什么？', optionIds: ['approve', 'reject'] } });
    assert.deepEqual(calls, []);
    assert.deepEqual(commands, ['work']);
  }
  output = [decide('approve')];
  await send('允许', first.messageId, authToken, 'one');
  await until(() => decisions.length === 1 && !dispatch.getQueueSnapshot().activeOperation && seen.some(m =>
    m.replyTo === source.messageId && m.sequence > forged.message.sequence));
  const second = reminders().at(-1)!;
  const next = (await pending())!;
  assert.notEqual(next.interruptId, original.interruptId);
  assert.deepEqual(decisions, ['approve']);
  assert.deepEqual(executions, ['private-first']);
  const before = calls.length;
  await send('允许', first.messageId);
  assert.equal(calls.length, before);
  assert.deepEqual(commands, ['work', 'review']);
  assert.equal((await pending())?.interruptId, next.interruptId);

  duringDecision = async () => channel.service.removeMember(me, channelId, me);
  await send('允许', second.messageId);
  assert.deepEqual(commands, ['work', 'review']);
  await channel.service.addMember(guest, channelId, me, { studio: true });
  duringDecision = undefined;
  output = [decide('reject')];
  await send('不要执行', second.messageId);
  await until(() => decisions.length === 2 && !dispatch.getQueueSnapshot().activeOperation);
  await send('允许', second.messageId);
  assert.deepEqual(decisions, ['approve', 'reject']);
  assert.deepEqual(executions, ['private-first']);
  assert.deepEqual(starts, ['run-0']);
  assert.deepEqual(resumes, [original, next].map(p => ({ runId: 'run-0', interruptId: p.interruptId })));
  assert.deepEqual(commands, ['work', 'review', 'review']);
  assert.ok(snapshotCalls.every(petId => petId === 'one'));
  assert.equal(await pending(), null);
  const page = await (await request('/channels/context?channelId=' + channelId, other)).json();
  for (const data of [seen, page, calls]) {
    const json = JSON.stringify(data);
    for (const hidden of ['private-', 'authority', 'fingerprint', 'approve-and-authorize-thread',
      original.interruptId, next.interruptId, sessionId]) assert.ok(!json.includes(hidden));
  }
});
