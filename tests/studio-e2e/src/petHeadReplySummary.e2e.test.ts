import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AIMessage } from '@langchain/core/messages';
import { prepareStudioWithHead } from '../../../packages/studio/src/createStudio';
import { attachPetHead, type HeadInput } from '../../../packages/studio/src/host/petHead';
import type { StudioEvent, StudioModelEndpoint } from '../../../packages/studio/src/studioContract';
import { createChannelPlugin } from '../../../plugins/channel/src/channelPlugin';
import type { ChannelMessage } from '../../../plugins/channel/src/channelService';

const human = { kind: 'human' as const, id: 'local' };
const body = '## 验证结果\n\n> **确认** [报告](artifact://workspace/report.pdf)\n\n'
  + '|范围|结果|\n|---|---|\n|第一项|通过|\n\n```ts\nconst code = 42;\n```\n\n' + '👩🏽‍💻中文e\u0301'.repeat(180) + '\n';
const deliverables = [{ uri: 'artifact://workspace/report.pdf', title: 'attachment-only title' }];
const improved = '第一项已通过验证。';

async function until(done: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (done()) return;
    await delay(5);
  }
  assert.fail('Timed out waiting for synthetic Channel activity.');
}

async function fixture(t: TestContext, answer: () => Promise<string>) {
  const channel = createChannelPlugin({ httpRoute: false });
  const decisions: HeadInput[] = [];
  const summaries: Array<{ petId: string; data: unknown; signal: AbortSignal; budget?: number }> = [];
  const events: StudioEvent[] = [];
  const dispatches: unknown[] = [];
  function endpoint(petId: string): StudioModelEndpoint {
    return {
      profileId: 'fixture', model: 'synthetic', apiKey: '', baseUrl: 'https://example.invalid',
      createChatModel: options => ({
        bindTools: () => ({
          invoke: async (messages: string[][]) => {
            const input = JSON.parse(messages[1]![1]!) as HeadInput;
            decisions.push(input);
            return new AIMessage({ content: '', tool_calls: [input.addressed
              ? { name: 'pet_head_respond', args: { reply: '收到。' }, id: 'reply' }
              : { name: 'pet_head_ignore', args: {}, id: 'ignore' }] });
          },
        }),
        invoke: async (messages: string[][], { signal }: { signal: AbortSignal }) => {
          summaries.push({ petId, data: messages.slice(1).map(row => JSON.parse(row[1]!)), signal, budget: options.maxOutputTokens });
          return new AIMessage(await answer());
        },
      }) as unknown as ReturnType<NonNullable<StudioModelEndpoint['createChatModel']>>,
    };
  }
  const prepared = prepareStudioWithHead({
    studioId: 'preview', definitions: [{ definitionId: 'worker', name: 'Worker' }], plugins: [channel],
    assemblePet: async () => ({
      close: async () => {},
      dispatch: {
        readExecution: () => ({ queued: [], recent: [] }),
        getQueueSnapshot: () => ({ state: 'open', activeOperation: null, queuedConversations: 0, queuedDispatches: 0 }),
        onQueueChange: () => () => undefined, onDispatchLifecycle: () => () => undefined,
        dispatch: async request => { dispatches.push(request); },
      },
    }),
  }, ({ registration, runtime }, signal) => attachPetHead({
    pet: registration, channel: channel.head, subscribe: studio.subscribe,
    readExecution: runtime.dispatch.readExecution, onDispatchLifecycle: runtime.dispatch.onDispatchLifecycle,
    resolveModel: () => endpoint(registration.petId),
  }, signal));
  const { studio } = prepared;
  t.after(() => studio.shutdown());
  await prepared.activatePlugins();
  studio.subscribe(event => { if (event.source === 'channel') events.push(event); });
  const { channelId } = (await channel.service.createChannel(human, { title: 'Fixture' })).channel;
  for (const petId of ['writer', 'peer']) {
    await studio.pets.create({ petId, name: petId, definitionId: 'worker', channelId });
  }
  await channel.service.reserveSession(channelId, 'writer', () => 'fixture-session');
  const complete = (messageId: string, text: string) => studio.notify({
    source: 'resident-pet', type: 'dispatch.message', occurredAt: new Date().toISOString(),
    payload: { invocationId: 'run', petId: 'writer', sessionId: 'fixture-session', scope: { namespace: 'channel', id: channelId },
      message: { type: 'message.completed', messageId, text, deliverables } },
  });
  const history = async () => (await channel.service.readContext(human, channelId)).messages;
  const created = () => events.filter(e => e.type === 'channel.message.created').map(e => e.payload as ChannelMessage);
  const updates: Array<{ channelId: string; messageId: string }> = [];
  channel.service.subscribeSummary((channelId, messageId) => updates.push({ channelId, messageId }));
  return { studio, channel, channelId, complete, history, created, updates, events, decisions, summaries, dispatches };
}

test('a blocked summary lets the original, its peer delivery and a later turn proceed in order', async t => {
  let finish!: (text: string) => void;
  const gate = new Promise<string>(resolve => { finish = resolve; });
  const f = await fixture(t, () => gate);
  f.complete('short', '好的。');
  f.complete('result', body);
  f.complete('result', 'duplicate delivery');
  await until(() => f.summaries.length === 1 && f.created().length === 2);
  const [short, original] = await f.history();
  assert.equal(short!.summary, undefined);
  assert.equal(original!.externalRef, 'result');
  assert.equal(original!.body, body);
  assert.deepEqual(original!.deliverables, deliverables);
  assert.deepEqual(f.created(), [short, original]);
  assert.ok(original!.summary?.startsWith('验证结果 确认 报告 范围 结果 第一项 通过'));
  assert.ok(!original!.summary!.includes('artifact:') && !original!.summary!.includes('const code'));
  assert.equal(Array.from(new Intl.Segmenter().segment(original!.summary!)).length, 500);
  assert.deepEqual(f.summaries.map(({ signal: _, ...request }) => request), [{ petId: 'writer', data: [{ body }], budget: 768 }]);

  const next = await f.channel.sendMessage(f.channelId, {
    body: '请确认', replyTo: original!.messageId, mentions: [{ participantId: 'pet:writer' }],
  }, human);
  await until(() => f.created().length === 4);
  const writer = f.decisions.find(input => input.pet.petId === 'writer')!;
  assert.equal(writer.message.messageId, next.message.messageId);
  assert.equal(writer.context.messages.at(-1)?.body, body);
  assert.equal(f.decisions.find(input => input.message.messageId === original!.messageId)?.message.body, body);
  assert.equal(f.created()[3]!.body, '收到。');
  assert.equal(f.created()[3]!.replyTo, next.message.messageId);
  assert.equal(f.updates.length, 0);
  f.complete('later', '后续简短回复');
  await until(() => f.created().length === 5 && f.decisions.some(input => input.message.body === '后续简短回复'));
  const before = await f.history();
  const calls = f.decisions.length;
  finish(improved);
  await until(() => f.updates.length === 1);
  assert.deepEqual(f.updates, [{ channelId: f.channelId, messageId: original!.messageId }]);
  assert.ok(!f.events.some(e => e.type === 'channel.message.summary'));
  assert.deepEqual(await f.history(), before.map(row => row.messageId === original!.messageId ? { ...row, summary: improved } : row));
  assert.deepEqual(f.created(), before);
  assert.equal(f.summaries.length, 1);
  assert.equal(f.decisions.length, calls);
  assert.deepEqual(f.dispatches, []);
  const context = await f.channel.head.readContext(f.channelId, 'writer', 100);
  assert.equal(context.messages[1]!.body, body);
  assert.equal(context.messages[1]!.summary, undefined);
});

for (const failure of ['provider', 'save', 'timeout', 'detach'] as const) {
  test(`summary ${failure} leaves the one committed excerpt intact`, async t => {
    let finish!: (value: string) => void;
    const gate = new Promise<string>(resolve => { finish = resolve; });
    const f = await fixture(t, async () => {
      if (failure === 'provider') throw new Error('synthetic provider error');
      return gate;
    });
    const deadline = new AbortController();
    if (failure === 'timeout') t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const save = failure === 'save'
      ? t.mock.method(f.channel.service, 'saveSummary', async () => { throw new Error('synthetic save failure'); })
      : t.mock.method(f.channel.service, 'saveSummary');
    f.complete('result', body);
    await until(() => f.summaries.length === 1 && f.created().length === 1);
    if (failure === 'timeout' || failure === 'detach') {
      f.complete('concurrent', '# Another report');
      await until(() => f.created().length === 2);
      if (failure === 'timeout') deadline.abort();
      else {
        await f.studio.pets.closeInstance('writer', { confirmStop: true });
        await f.studio.pets.reopenInstance('writer');
      }
      assert.ok(f.summaries[0]!.signal.aborted);
    }
    finish(improved);
    await delay(0);
    f.complete('fence', 'end');
    await until(() => f.created().at(-1)?.body === 'end');
    assert.equal(f.summaries.length, 1);
    assert.equal(save.mock.callCount(), failure === 'save' ? 1 : 0);
    assert.ok(f.created()[0]!.summary);
    assert.deepEqual(await f.history(), f.created());
    assert.deepEqual(f.updates, []);
    assert.deepEqual(f.dispatches, []);
  });
}

test('ordinary replies up to 500 graphemes and oversized model inputs use no summary call', async t => {
  const f = await fixture(t, async () => improved);
  const short = '界'.repeat(498) + '👩🏽‍💻e\u0301';
  f.complete('short', short);
  f.complete('large', '文'.repeat(24_001));
  f.complete('fence', 'done');
  await until(() => f.decisions.some(input => input.message.body === 'done'));
  const rows = await f.history();
  assert.equal(rows[0]!.body, short);
  assert.equal(rows[0]!.summary, undefined);
  assert.equal(rows[1]!.summary, '文'.repeat(499) + '…');
  assert.equal(rows[1]!.body.length, 24_001);
  assert.deepEqual(f.summaries, []);
});
