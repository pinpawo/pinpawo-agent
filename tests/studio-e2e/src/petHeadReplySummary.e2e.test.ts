import { AIMessage } from '@langchain/core/messages';
import { createStudioHttpPlugin } from '@pinpawo-plugin/studio-http';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { PetDispatchPort } from 'pinpawo/host-runtime';
import { prepareStudio } from '../../../packages/studio/src/createStudio';
import { attachPetHead } from '../../../packages/studio/src/host/petHead';
import type { StudioModelEndpoint } from '../../../packages/studio/src/studioContract';
import { createChannelPlugin } from '../../../plugins/channel/src/channelPlugin';
import type { ChannelMessage } from '../../../plugins/channel/src/channelService';

const owner = { kind: 'human' as const, id: 'local' };
const report = '    indented code\n\n# 进展\n' + '本周更新。'.repeat(300) + '\n[@Owner](participant:human:local)  \n';
const files = [{ uri: 'artifact://report/output.pdf', title: 'Output' }];
type Listener = Parameters<PetDispatchPort['onDispatchLifecycle']>[0];

async function until(done: () => boolean, timeout = 2500) {
  const end = Date.now() + timeout;
  while (!done()) {
    assert.ok(Date.now() < end, 'Timed out waiting for a committed Channel message');
    await delay(5);
  }
}

// Real lifecycle subscription, Pet Head, Channel storage, event and HTTP paths.
// Only resident execution and the model's response are controlled here.
async function fixture(t: TestContext, respond: (text: string, signal: AbortSignal) => Promise<AIMessage>) {
  const listeners = new Map<string, Set<Listener>>();
  const requests: Parameters<PetDispatchPort['dispatch']>[0][] = [];
  const invocations: unknown[] = [];
  const channel = createChannelPlugin();
  const http = createStudioHttpPlugin({ port: 0, authToken: 'summary-test-token' });
  const prepared = prepareStudio({
    studioId: 'reply-summary', definitions: [{ definitionId: 'writer', name: 'Writer' }], plugins: [channel, http],
    assemblePet: async ({ petId }) => {
      const live = new Set<Listener>();
      listeners.set(petId, live);
      return {
        dispatch: {
          readExecution: () => ({ queued: [], recent: [] }),
          getQueueSnapshot: () => ({ state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0 }),
          onQueueChange: () => () => {},
          onDispatchLifecycle: listener => { live.add(listener); return () => live.delete(listener); },
          dispatch: async request => { requests.push(request); },
        }, close: async () => {},
      };
    },
    subscribePetTimeline: ({ registration, runtime }, signal) => attachPetHead({
      pet: registration, channel: channel.head, subscribe: prepared.studio.subscribe,
      readExecution: runtime.dispatch.readExecution, onDispatchLifecycle: runtime.dispatch.onDispatchLifecycle,
      resolveModel: () => ({
        createChatModel: () => ({
          bindTools: () => ({ invoke: async () => new AIMessage({ content: '', tool_calls: [{ name: 'pet_head_ignore', args: {}, id: 'ignore' }] }) }),
          invoke: (messages: [string, string][], options: { signal: AbortSignal }) => {
            const input = JSON.parse(messages[1]![1]);
            invocations.push({ input, roles: messages.map(([role]) => role), keys: Object.keys(options) });
            return respond(input.reply, options.signal);
          },
        }),
      } as unknown as StudioModelEndpoint),
    }, signal),
  });
  const { studio } = prepared;
  t.after(() => studio.shutdown());
  await prepared.activatePlugins();
  const base = 'http://127.0.0.1:' + http.address()!.port;
  const headers = { Authorization: 'Bearer summary-test-token', 'Content-Type': 'application/json' };
  const committed: ChannelMessage[] = [];
  channel.service.subscribe(event => {
    if (event.type === 'channel.message.created') committed.push(event.payload);
  });
  async function addPet(petId: string) {
    const { channel: { channelId } } = await channel.service.createChannel(owner, { title: petId, pets: [] });
    await studio.pets.create({ petId, definitionId: 'writer', name: petId, channelId });
    const { sessionId } = await channel.service.confirmSession(
      await channel.service.reserveSession(channelId, petId, () => petId + ':session'),
    );
    function emit(messageId: string, text: string, deliverables?: typeof files) {
      for (const listener of listeners.get(petId)!) listener({
        state: 'message', dispatchId: messageId, request: 'write', sessionId, scope: { namespace: 'channel', id: channelId },
        message: { type: 'message.completed', messageId, role: 'assistant', text, ...(deliverables ? { deliverables } : {}) },
      });
    }
    return { channelId, sessionId, emit };
  }
  return { channel, studio, committed, base, headers, requests, invocations, addPet };
}

test('a long Pet reply adds a presentation-only preview to the original Channel message, never a second message', async t => {
  const preview = '本周已更新，报告见附件。';
  const { channel, committed, base, headers, requests, invocations, addPet } = await fixture(t, async () => new AIMessage(preview));
  const { channelId, sessionId, emit } = await addPet('one');
  const short = 'Done.\n';
  emit('short', short);
  emit('report', report, files);
  emit('report', report, files);
  emit('after', 'Done');
  await until(() => committed.length >= 3);
  const response = await fetch(base + '/channels/context?channelId=' + channelId, { headers });
  assert.equal(response.status, 200);
  const { messages } = await response.json() as { messages: ChannelMessage[] };
  assert.deepEqual(messages, committed);
  assert.deepEqual(messages.map(m => m.body), [short, report, 'Done']);
  assert.deepEqual(messages.map(m => Object.hasOwn(m, 'summaryText')), [false, true, false]);
  assert.equal(messages[1]!.summaryText, preview);
  assert.deepEqual(messages[1]!.deliverables, files);
  assert.deepEqual(messages[1]!.mentions.map(m => m.participantId), ['human:local']);
  assert.deepEqual(invocations, [{ input: { reply: report }, roles: ['system', 'human'], keys: ['signal'] }]);

  const original = (await channel.service.readContext({ kind: 'pet', id: 'one' }, channelId)).messages[1]!;
  assert.equal(original.body, report);
  assert.ok(!Object.hasOwn(original, 'summaryText'));
  const reply = await channel.service.postMessage(owner, channelId, { body: 'Next', replyTo: original.messageId });
  await channel.head.dispatch(channelId, 'one', reply.message.messageId, new AbortController().signal, sessionId);
  assert.equal(requests.length, 1);
  const payload = JSON.parse(requests[0]!.request.split('\n').slice(1, -1).join('\n'));
  assert.deepEqual(payload.referencedMessage, original);
  assert.deepEqual(requests[0]!.attachments, files);
  const forged = await fetch(base + '/channels/messages', {
    method: 'POST', headers, body: JSON.stringify({ channelId, body: report, summaryText: 'Fake' }),
  });
  assert.equal(forged.status, 400);
});

test('the Head projects its own direct reply without another model call', async t => {
  const { channel, committed, invocations, addPet } = await fixture(t, async () => new AIMessage('A short preview.'));
  const { channelId, sessionId } = await addPet('one');
  const signal = new AbortController().signal;
  const source = await channel.service.postMessage(owner, channelId, { body: 'Question' });
  await channel.head.reply(channelId, 'one', source.message.messageId, report, signal);
  const approval = 'Approval needed.';
  await channel.head.reply(channelId, 'one', source.message.messageId, approval, signal, {
    pendingReview: { sessionId, interruptId: 'interrupt' },
  });
  const second = await channel.service.postMessage(owner, channelId, { body: 'Next question' });
  const short = '好'.repeat(500);
  await channel.head.reply(channelId, 'one', second.message.messageId, short, signal);
  const replies = committed.filter(m => m.author.kind === 'pet');
  assert.deepEqual(replies.map(m => [m.body, m.summaryText, m.replyTo]), [
    [report, '进展\n' + '本周更新。'.repeat(99) + '本…', source.message.messageId],
    [approval, undefined, source.message.messageId],
    [short, undefined, second.message.messageId],
  ]);
  assert.equal(invocations.length, 0);
});

test('failed, formatted, empty, unchanged or truncated previews fall back to the exact original', async t => {
  const { committed, invocations, addPet } = await fixture(t, async body => {
    if (body.startsWith('oversized')) return new AIMessage('字'.repeat(501));
    if (body.startsWith('failed')) throw new Error('offline');
    if (body.startsWith('formatted')) return new AIMessage('**Result**');
    if (body.startsWith('internal')) return new AIMessage('See artifact://report/output.pdf');
    if (body.startsWith('truncated')) return new AIMessage({ content: 'cut off', response_metadata: { finish_reason: 'length' } });
    return new AIMessage(body.startsWith('empty') ? '' : body);
  });
  const { emit } = await addPet('one');
  const bodies = ['failed', 'formatted', 'internal', 'empty', 'unchanged', 'truncated', 'oversized'].map(name => name + '界'.repeat(550));
  bodies.forEach((body, index) => emit(String(index), body, files));
  await until(() => committed.length === bodies.length);
  assert.equal(invocations.length, bodies.length);
  assert.deepEqual(committed.map(m => m.body), bodies);
  for (const m of committed) {
    assert.equal(m.summaryText, m.body.slice(0, 499) + '…');
    assert.deepEqual(m.deliverables, files);
  }
});

test('a stuck provider cannot block another Channel, reorder same-Channel replies or lose the original on timeout', async t => {
  const timeout = new AbortController();
  const deadline = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 8_000 ? timeout.signal : deadline(ms));
  const { committed, invocations, addPet } = await fixture(t, async () => new Promise<AIMessage>(() => {}));
  const one = await addPet('one');
  const two = await addPet('two');
  one.emit('slow', report, files);
  await until(() => invocations.length === 1);
  one.emit('next', 'Later');
  two.emit('fast', 'Independent');
  await until(() => committed.length > 0);
  assert.deepEqual(committed.map(m => m.body), ['Independent']);
  timeout.abort();
  await until(() => committed.length === 3);
  assert.deepEqual(committed.map(m => m.body), ['Independent', report, 'Later']);
  assert.deepEqual(committed[1]!.deliverables, files);
  assert.ok(committed[1]!.summaryText?.startsWith('进展'));
  assert.ok(committed[1]!.summaryText!.length <= 500);
  assert.equal(committed[0]!.summaryText, undefined);
  assert.equal(committed[2]!.summaryText, undefined);
});

test('shutdown cancels a non-cooperative summary and drains the accepted reply before storage closes', { timeout: 4000 }, async t => {
  let signal: AbortSignal | undefined;
  const { studio, committed, addPet } = await fixture(t, async (_, active) => {
    signal = active;
    return new Promise<AIMessage>(() => {});
  });
  const { emit } = await addPet('one');
  emit('pending', report, files);
  await until(() => !!signal);
  await studio.shutdown();
  assert.equal(signal?.aborted, true);
  assert.deepEqual(committed.map(m => m.body), [report]);
  assert.deepEqual(committed[0]!.deliverables, files);
  assert.ok(committed[0]!.summaryText?.startsWith('进展'));
  assert.ok(committed[0]!.summaryText!.length <= 500);
});

test('only a long plain reply needs the Head; canonical 499/500/501 CJK and grapheme clusters survive', async t => {
  const emoji = '👩🏽‍💻';
  const { committed, invocations, addPet } = await fixture(t, async () => new AIMessage(emoji.repeat(500)));
  const { emit } = await addPet('one');
  const bodies = ['字'.repeat(499), '字'.repeat(500), '字'.repeat(501), emoji.repeat(500), 'e\u0301'.repeat(501)];
  bodies.forEach((body, index) => emit(String(index), body));
  await until(() => committed.length === bodies.length);
  assert.equal(invocations.length, 2);
  assert.deepEqual(committed.map(m => m.body), bodies);
  assert.deepEqual(committed.map(m => m.summaryText), [undefined, undefined, emoji.repeat(500), undefined, emoji.repeat(500)]);
});

test('short rich deliveries have a plain reader reference, not raw code or a table; ordinary attached replies stay plain', async t => {
  const { committed, invocations, addPet } = await fixture(t, async () => { throw new Error('offline'); });
  const { emit } = await addPet('one');
  const bodies = ['# 说明\n\n**还需确认。**', '~~~js\nrun();\n~~~', '| Name | Result |\n|---|---|\n| A | 7 |', '附件见下方。',
    '# Detail\n\n~~~js\n' + 'run();'.repeat(100) + '\n~~~'];
  bodies.forEach((body, index) => emit(String(index), body, files));
  await until(() => committed.length === bodies.length);
  assert.equal(invocations.length, 3);
  assert.deepEqual(committed.map(m => m.body), bodies);
  assert.deepEqual(committed.map(m => m.summaryText), ['说明\n还需确认。', 'Open the full reply.', 'Open the full reply.', undefined, 'Detail']);
  for (const m of committed) assert.deepEqual(m.deliverables, files);
});
