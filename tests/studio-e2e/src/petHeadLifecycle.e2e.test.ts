import { AIMessage } from '@langchain/core/messages';
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareStudio } from '../../../packages/studio/src/createStudio';
import { bindPetHeadChannel, createPetHead, type HeadResponse, type HeadInput } from '../../../packages/studio/src/host/petHead';
import { createChannelPlugin } from '../../../plugins/channel/src/channelPlugin';

const human = { kind: 'human' as const, id: 'local' };
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for a Head decision.');
}

function response(args: HeadResponse) {
  return new AIMessage({ content: '', tool_calls: [{ name: 'pet_head_respond', args, id: 'dispatch' }] });
}

test('real Channel events follow Pet close, reopen and remove without replay or late dispatch', async () => {
  const channel = createChannelPlugin({ httpRoute: false });
  const subscriptionTopics: string[] = [];
  const observed: string[] = [];
  const dispatched: unknown[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<HeadResponse>>>();
  const chooseResponse = async ({ message }: HeadInput): Promise<AIMessage> => {
    observed.push(message.body);
    const wait = pending.get(message.body);
    return response(wait ? await wait.promise : { shouldDispatch: false, reply: null });
  };
  const prepared = prepareStudio({
    studioId: 'head-lifecycle', definitions: [{ definitionId: 'worker', name: 'Worker' }], plugins: [channel],
    assemblePet: async () => ({
      dispatch: {
        readExecution: () => ({ queued: [], recent: [] }),
        getQueueSnapshot: () => ({ state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0 }),
        onQueueChange: () => () => {}, onDispatchLifecycle: () => () => {},
        dispatch: async request => { assert.ok(request.kind === 'work'); dispatched.push(request); },
      }, close: async () => {},
    }),
    subscribePetTimeline: ({ registration, runtime }, signal) => {
      const bound = bindPetHeadChannel(registration.channelId, channel.head, (handler, filter) => {
        assert.ok(filter);
        assert.deepEqual(filter, { source: 'channel', topic: registration.channelId });
        subscriptionTopics.push(filter.topic);
        return prepared.studio.subscribe(handler, filter);
      });
      const handle = createPetHead({ pet: registration, channel: bound, readExecution: runtime.dispatch.readExecution, chooseRoute: async () => new AIMessage({ content: '', tool_calls: [{ name: 'pet_head_handle_message', args: {}, id: 'route' }] }), chooseResponse });
      return bound.subscribe(message => handle(message, signal));
    },
  });
  const studio = prepared.studio;
  try {
    await prepared.activatePlugins();
    const { channel: { channelId } } = await channel.service.createChannel(human, { title: 'Lifecycle', pets: [] });
    await studio.pets.create({ petId: 'worker', definitionId: 'worker', name: 'Worker', channelId });
    const post = async (body: string) => channel.service.postMessage(human, channelId, { body });
    const first = deferred<HeadResponse>();
    pending.set('held before close', first);
    await post('held before close');
    await waitFor(() => observed.includes('held before close'));
    await studio.pets.closeInstance('worker', { confirmStop: true });
    first.resolve({ shouldDispatch: true, reply: null });
    await post('while closed');
    await studio.pets.reopenInstance('worker');
    assert.deepEqual(subscriptionTopics, [channelId, channelId], 'reopening creates a fresh owner-Channel subscription');
    await post('after reopen');
    await waitFor(() => observed.includes('after reopen'));
    assert.deepEqual(observed, ['held before close', 'after reopen']);
    assert.equal(dispatched.length, 0, 'a decision finishing after Close cannot dispatch');
    const second = deferred<HeadResponse>();
    pending.set('held before remove', second);
    await post('held before remove');
    await waitFor(() => observed.includes('held before remove'));
    await studio.pets.removeInstance('worker', { confirmStop: true });
    second.resolve({ shouldDispatch: true, reply: null });
    await post('after remove');
    await tick();
    assert.deepEqual(observed, ['held before close', 'after reopen', 'held before remove']);
    assert.equal(dispatched.length, 0, 'a decision finishing after Remove cannot dispatch');
  } finally { await studio.shutdown(); }
});

test('a live Head consumes Agent output once and a human reply, but not an automated Head reply', async () => {
  const channel = createChannelPlugin({ httpRoute: false });
  const observed: string[] = [];
  const prepared = prepareStudio({
    studioId: 'head-external-ref', definitions: [{ definitionId: 'worker', name: 'Worker' }], plugins: [channel],
    assemblePet: async () => ({
      dispatch: {
        readExecution: () => ({ queued: [], recent: [] }),
        getQueueSnapshot: () => ({ state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0 }),
        onQueueChange: () => () => {}, onDispatchLifecycle: () => () => {}, dispatch: async () => {},
      }, close: async () => {},
    }),
    subscribePetTimeline: ({ registration, runtime }, signal) => {
      const bound = bindPetHeadChannel(registration.channelId, channel.head, prepared.studio.subscribe);
      const handle = createPetHead({ pet: registration, channel: bound, readExecution: runtime.dispatch.readExecution, chooseRoute: async () => new AIMessage({ content: '', tool_calls: [{ name: 'pet_head_handle_message', args: {}, id: 'route' }] }),
        chooseResponse: async ({ pet, message }) => { if (pet.petId === 'observer') observed.push(message.body); return response({ shouldDispatch: false, reply: null }); },
      });
      return bound.subscribe(message => handle(message, signal));
    },
  });
  const studio = prepared.studio;
  try {
    await prepared.activatePlugins();
    const { channel: { channelId } } = await channel.service.createChannel(human, { title: 'Deduplication', pets: [] });
    for (const petId of ['source', 'observer']) await studio.pets.create({ petId, definitionId: 'worker', name: petId, channelId });
    const source = { kind: 'pet' as const, id: 'source' };
    const first = await channel.service.postMessage(source, channelId, { body: 'first output' }, { externalRef: 'same-output' });
    const duplicate = await channel.service.postMessage(source, channelId, { body: 'duplicate output' }, { externalRef: 'same-output' });
    assert.equal(first.created, true);
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.message.messageId, first.message.messageId);
    await channel.head.reply(channelId, source.id, first.message.messageId, 'automated ack', new AbortController().signal);
    const timeline = (await channel.service.readContext(human, channelId)).messages;
    const ack = timeline.find(message => message.body === 'automated ack');
    assert.ok(ack, 'the automated reply is still visible in the Timeline');
    await channel.service.postMessage(human, channelId, { body: 'thanks', replyTo: ack.messageId });
    await channel.service.postMessage(human, channelId, { body: 'barrier' });
    await waitFor(() => observed.includes('barrier'));
    assert.deepEqual(observed, ['first output', 'thanks', 'barrier']);
  } finally { await studio.shutdown(); }
});

test('response and work both use Host admission without Head final text and preserve source attachments', async () => {
  const channel = createChannelPlugin({ httpRoute: false });
  const observed: string[] = [];
  const dispatched: Array<{ request: string; attachments?: unknown; scope?: unknown; session?: unknown; delivery?: unknown }> = [];
  let triggerInput: HeadInput | undefined;
  const prepared = prepareStudio({
    studioId: 'head-delivery', definitions: [{ definitionId: 'worker', name: 'Worker' }], plugins: [channel],
    assemblePet: async () => ({
      dispatch: {
        readExecution: () => ({ queued: [], recent: [] }),
        getQueueSnapshot: () => ({ state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0 }),
        onQueueChange: () => () => {}, onDispatchLifecycle: () => () => {},
        dispatch: async request => { assert.ok(request.kind === 'work'); dispatched.push(request); },
      }, close: async () => {},
    }),
    subscribePetTimeline: ({ registration, runtime }, signal) => {
      const bound = bindPetHeadChannel(registration.channelId, channel.head, prepared.studio.subscribe);
      const handle = createPetHead({ pet: registration, channel: bound, readExecution: runtime.dispatch.readExecution, chooseRoute: async () => new AIMessage({ content: '', tool_calls: [{ name: 'pet_head_handle_message', args: {}, id: 'route' }] }),
        chooseResponse: async (input) => {
          const { message } = input;
          observed.push(message.body);
          if (message.body === 'inspect attachment') triggerInput = input;
          if (message.body === 'short question') return response({ shouldDispatch: true, reply: null });
          if (message.body === 'inspect attachment') return response({ shouldDispatch: true, reply: null });
          return response({ shouldDispatch: false, reply: null });
        },
      });
      return bound.subscribe(message => handle(message, signal));
    },
  });
  const studio = prepared.studio;
  try {
    await prepared.activatePlugins();
    const { channel: { channelId } } = await channel.service.createChannel(human, { title: 'Delivery', pets: [] });
    await studio.pets.create({ petId: 'worker', definitionId: 'worker', name: 'Worker', channelId });
    const question = await channel.service.postMessage(human, channelId, { body: 'short question' });
    await waitFor(() => observed.includes('short question'));
    await waitFor(() => dispatched.length === 1);
    const messages = (await channel.service.readContext(human, channelId)).messages;
    assert.deepEqual(messages.map(message => message.messageId), [question.message.messageId], 'admission alone is not a final reply');
    const firstSession = await channel.service.listSessions(human, channelId);
    assert.equal(firstSession.length, 1);
    assert.equal(firstSession[0]!.registered, true);
    await studio.pets.closeInstance('worker', { confirmStop: true });
    const referencedAttachments = [{ uri: 'https://example.com/older.png', title: 'Older' }];
    const referenced = await channel.service.postMessage(human, channelId, { body: 'older source', deliverables: referencedAttachments });
    for (let index = 0; index < 51; index++) await channel.service.postMessage(human, channelId, { body: `offline ${index}` });
    await studio.pets.reopenInstance('worker');
    const attachments = [{ uri: 'https://example.com/source.png', title: 'Source' }];
    await channel.service.postMessage(human, channelId, { body: 'inspect attachment', replyTo: referenced.message.messageId, deliverables: attachments });
    await waitFor(() => dispatched.length === 2);
    assert.deepEqual(dispatched[1]!.attachments, [...attachments, ...referencedAttachments]);
    assert.equal(triggerInput?.context.messages.length, 10);
    assert.equal(triggerInput?.context.messages.some(message => message.messageId === referenced.message.messageId), false);
    assert.deepEqual(triggerInput?.context.referencedMessage, referenced.message, 'an explicit older reply remains available outside the context window');
    assert.ok(dispatched[1]!.request.includes(referenced.message.messageId), 'dispatch preserves the referenced source');
    assert.deepEqual(dispatched[1]!.scope, { namespace: 'channel', id: channelId });
    assert.ok(dispatched[1]!.session, 'admission uses the Channel session');
    assert.equal(dispatched[1]!.delivery, undefined, 'Head uses ordinary admission for a registered Session');
    assert.deepEqual(await channel.service.listSessions(human, channelId), firstSession, 'work after response reuses the same retained session');
    assert.deepEqual(observed, ['short question', 'inspect attachment'], 'own reply does not trigger the Head');
  } finally { await studio.shutdown(); }
});
