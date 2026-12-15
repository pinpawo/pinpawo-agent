import assert from 'node:assert/strict';
import test from 'node:test';
import { sql } from 'kysely';
import {
  KyselyClientStore, StudioClients, clientMigrations, createStudioStorage, type ClientDatabase, type StudioStorageConfig,
} from '@pinpawo/studio-core';
import { createPglitePool } from '../../../tests/support/pglitePool';
import { ChannelAccessError, ChannelLastHumanError, ChannelNotFoundError, ChannelService, type ChannelEvent } from './channelService';
import type { ChannelStore, MemberRef } from './store/channelStore';
import { KyselyChannelStore, channelMigrations, type ChannelDatabase } from './store/kysely';

const owner: MemberRef = { kind: 'human', id: 'owner' };
const guest: MemberRef = { kind: 'human', id: 'guest' };
const executor: MemberRef = { kind: 'pet', id: 'executor' };
type LivePet = { petId: string; name: string; channelId: string; createdAt: string };
const liveByService = new WeakMap<ChannelService, LivePet[]>();
function fixtureService(options: Omit<ConstructorParameters<typeof ChannelService>[0], 'pets' | 'removePet'>) {
  const live: LivePet[] = [];
  const service = new ChannelService({ ...options, pets: () => live,
    removePet: async petId => { const index = live.findIndex(pet => pet.petId === petId); if (index >= 0) live.splice(index, 1); } });
  liveByService.set(service, live);
  return service;
}
/** Create the Channel first, then explicitly provision new owned fixture instances. */
async function createChannelWithInstances(service: ChannelService, actor: MemberRef,
  input: { title: string; description?: string; prompt?: string }, instanceIds: string[],
  authority?: { studio: boolean }) {
  const result = await service.createChannel(actor, { ...input, pets: [] }, authority);
  const live = liveByService.get(service)!;
  for (const petId of instanceIds) {
    assert.ok(!live.some(pet => pet.petId === petId), 'fixture instances cannot be reparented');
    live.push({ petId, name: petId === 'executor' ? 'Executor' : petId, channelId: result.channel.channelId, createdAt: result.channel.createdAt });
  }
  return { ...result, members: (await service.readContext(actor, result.channel.channelId)).members };
}
/** Studio clients as Channel sees them: `retired` is revoked. */
const clients = new Map([['owner', 'owner'], ['guest', 'guest'], ['retired', 'Retired'], ['other-human', 'Other'], ['unnamed', 'subject']]);
const humans = async (id: string) => clients.has(id) ? { label: id === 'unnamed' ? null : clients.get(id)!, active: id !== 'retired' } : undefined;

const backends: Array<[string, () => StudioStorageConfig]> = [
  ['sqlite', () => ({ kind: 'sqlite', path: ':memory:' })],
  ['postgres', () => ({ kind: 'postgres', pool: createPglitePool() })],
];

for (const [backend, config] of backends) {
  /** A Channel service on a fresh database of this backend. */
  async function withService(run: (service: ChannelService, store: ChannelStore) => Promise<void>, wrap = (store: ChannelStore) => store) {
    const storage = createStudioStorage(config());
    try {
      const store = new KyselyChannelStore(await storage.open<ChannelDatabase>('channel', channelMigrations(storage.dialect)));
      await run(fixtureService({ store: wrap(store), humans }), store);
    } finally { await storage.close(); }
  }

  test(`${backend}: only the exact pending preview can be replaced, with no new sequence or replay`, () => withService(async (service, store) => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Reports' }, ['executor'])).channel;
    const signal = new AbortController().signal;
    const events: ChannelEvent[] = [];
    const updates: string[][] = [];
    service.subscribeSummary((channelId, messageId) => updates.push([channelId, messageId]));
    service.subscribe(event => events.push(event));
    const body = '## 输出\n\n- [确认](https://example.invalid)\n- **完成**\n';
    const { message } = await service.postMessage(executor, channelId, { body }, { externalRef: 'result' });
    assert.equal(message.body, body);
    assert.equal(message.summary, '输出 确认 完成');
    await assert.rejects(service.postMessage(owner, channelId, { body, summary: 'forged' }));
    for (const stale of [{ body: 'changed' }, { externalRef: 'changed' }, { summary: 'changed' }, { sequence: 5 }, { messageId: 'missing' }]) {
      await service.saveSummary({ ...message, ...stale }, 'stale', signal);
    }
    for (const invalid of [' ', '界'.repeat(501), '**bold**', 'artifact://private/file', '[link](https://example.invalid)']) {
      await service.saveSummary(message, invalid, signal);
    }
    assert.deepEqual(await store.getMessage(channelId, message.messageId), message);
    await service.saveSummary(message, 'First update', signal);
    await service.saveSummary(message, 'Late update', signal);
    const duplicate = await service.postMessage(executor, channelId, { body: 'changed' }, { externalRef: 'result' });
    assert.equal(duplicate.created, false);
    assert.deepEqual(duplicate.message, { ...message, summary: 'First update' });
    assert.deepEqual(events.map(event => event.type), ['channel.message.created']);
    assert.deepEqual(updates, [[channelId, message.messageId]]);
    assert.deepEqual((await service.readContext(owner, channelId)).messages, [duplicate.message]);

    const old = await store.appendMessage({ channelId, author: executor, body, messageId: 'old', externalRef: 'prior',
      mentions: [], occurredAt: message.occurredAt });
    await service.saveSummary(old, 'never replay', signal);
    assert.deepEqual(await service.getMessage(channelId, 'old'), old);
    await service.dissolveChannel(owner, channelId, async () => {});
    await service.saveSummary(message, 'gone', signal);
    assert.deepEqual((await store.readMessages(channelId, { limit: 10 })).items, []);
  }));

  test(`${backend}: task states survive projection and cannot be erased by a prose refinement`, () => withService(async service => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Tasks' }, ['executor'])).channel;
    const body = '- [ ] Release approved\n  - [X] **Notes** written\n- [ ] Other';
    const { message } = await service.postMessage(executor, channelId, { body }, { externalRef: 'tasks' });
    assert.equal(message.summary, '[ ] Release approved [x] Notes written [ ] Other');
    await service.saveSummary(message, 'Release approved', new AbortController().signal);
    assert.deepEqual(await service.getMessage(channelId, message.messageId), message);
    assert.equal(message.body, body);
  }));

  test(`${backend}: creator dissolution retires Pets before purging only this Channel's records`, () => withService(async (service, store) => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Remove me' }, ['executor'])).channel;
    const other = (await service.createChannel(owner, { title: 'Keep me' })).channel.channelId;
    await service.addMember(owner, channelId, guest);
    await service.applyToJoin({ kind: 'human', id: 'other-human' }, channelId);
    await service.confirmSession(await service.reserveSession(channelId, 'executor', () => 'bound-session'));
    const { message } = await service.postMessage(owner, channelId, { body: 'Remove this', deliverables: [{ uri: 'artifact://workspace/shared.png', title: 'Shared' }] });
    const saved = (await service.postMessage(owner, other, { body: 'Keep this', deliverables: message.deliverables })).message;
    let calls = 0;
    await assert.rejects(service.dissolveChannel(guest, channelId, async () => { calls++; }), ChannelAccessError);
    await assert.rejects(service.dissolveChannel({ kind: 'pet', id: owner.id }, channelId, async () => { calls++; }), ChannelAccessError);
    assert.equal(calls, 0);
    assert.ok(await store.getMessage(channelId, message.messageId));

    await assert.rejects(service.dissolveChannel(owner, channelId, async () => { throw new Error('Pet did not stop'); }), /did not stop/);
    assert.ok(await store.getMessage(channelId, message.messageId), 'stop failure must not purge history');
    assert.equal(service.isDissolving(channelId), false);

    const events: string[] = [];
    service.subscribe(event => { events.push(event.type); });
    await service.dissolveChannel(owner, channelId, async id => {
      assert.equal(id, channelId);
      assert.ok(await store.getMessage(id, message.messageId), 'history remains until stop finishes');
      await assert.rejects(service.postMessage(owner, id, { body: 'Late write' }), /being dissolved/);
      await assert.rejects(service.dissolveChannel(owner, id, async () => { calls++; }), /already being dissolved/);
      calls++;
    });
    assert.equal(calls, 1);
    assert.deepEqual(events, ['channel.dissolved']);
    assert.equal(await store.getChannel(channelId), undefined);
    assert.equal(await store.getMessage(channelId, message.messageId), undefined);
    assert.deepEqual(await store.listMembers(channelId), []);
    assert.deepEqual(await store.listSessions(channelId), []);
    assert.deepEqual(await store.listJoinRequests({ clientId: 'other-human' }), []);
    assert.deepEqual(await store.getMessage(other, saved.messageId), saved);
    await assert.rejects(service.dissolveChannel(owner, channelId, async () => { calls++; }), ChannelNotFoundError);
    assert.equal(calls, 1);
  }));

  test(`${backend}: join requests stay private until the creator approves the exact request once`, () => withService(async service => {
    const member: MemberRef = { kind: 'human', id: 'other-human' };
    const { channelId } = (await service.createChannel(owner, { title: 'Private' })).channel;
    await service.addMember(owner, channelId, member);
    await assert.rejects(service.addMember(member, channelId, guest), ChannelAccessError);
    await assert.rejects(service.applyToJoin({ kind: 'human', id: 'unnamed' }, channelId), /display name/);
    const [first, repeat] = await Promise.all([service.applyToJoin(guest, channelId), service.applyToJoin(guest, channelId)]);
    assert.deepEqual(first, repeat);
    assert.equal(first.status, 'pending');
    assert.deepEqual((await service.listChannels(guest)).channels, []);
    await assert.rejects(service.readContext(guest, channelId), ChannelAccessError);
    await assert.rejects(service.postMessage(guest, channelId, { body: 'Not yet' }), ChannelAccessError);
    await assert.rejects(service.listJoinRequests(member, channelId), ChannelAccessError);
    await assert.rejects(service.decideJoinRequest(member, channelId, first.requestId, 'approve'), ChannelAccessError);
    await assert.rejects(service.removeMember(member, channelId, owner), /Resolve pending/);
    assert.deepEqual(await service.listJoinRequests(guest), [first]);
    assert.deepEqual(await service.listJoinRequests(owner, channelId), [first]);
    assert.equal((await service.withdrawJoinRequest(guest, channelId, first.requestId)).status, 'withdrawn');
    const second = await service.applyToJoin(guest, channelId);
    assert.notEqual(second.requestId, first.requestId);
    await assert.rejects(service.decideJoinRequest(owner, channelId, first.requestId, 'approve'), ChannelNotFoundError);
    assert.equal((await service.decideJoinRequest(owner, channelId, second.requestId, 'reject')).status, 'rejected');
    const third = await service.applyToJoin(guest, channelId);
    const joined: ChannelEvent[] = [];
    service.subscribe(event => joined.push(event));
    const approvals = await Promise.all(Array.from({ length: 3 }, () => service.decideJoinRequest(owner, channelId, third.requestId, 'approve')));
    assert.ok(approvals.every(value => value.status === 'approved'));
    assert.equal(joined.filter(event => event.type === 'channel.member.joined').length, 1);
    assert.equal((await service.readContext(guest, channelId)).members.filter(value => value.id === guest.id).length, 1);
    assert.deepEqual(await service.listJoinRequests(owner, channelId), []);
    await service.removeMember(owner, channelId, owner);
    await service.removeMember(member, channelId, guest);
    await assert.rejects(service.applyToJoin(guest, channelId), /cannot accept applications/);
  }));

  test(`${backend}: Head replies deduplicate by exact source without resident membership bypass`, () => withService(async (service, store) => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Head replies' }, ['executor'])).channel;
    const source = (await service.postMessage(owner, channelId, { body: 'Please inspect the question.' })).message;
    const options = { headReplyTo: source.messageId };
    const first = await service.postMessage(executor, channelId, { body: 'I can discuss this.', replyTo: source.messageId }, options);
    const duplicate = await service.postMessage(executor, channelId, { body: 'Changed duplicate.', replyTo: source.messageId }, options);
    assert.equal(first.created, true);
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.message.messageId, first.message.messageId);
    assert.equal(duplicate.message.replyTo, source.messageId);
    const reminder = (id: string) => service.postMessage(executor, channelId,
      { body: 'Waiting for review.', replyTo: source.messageId }, { ...options, headReviewInterruptId: id });
    const [firstWait, duplicateWait] = await Promise.all([reminder('wait-1'), reminder('wait-1')]);
    assert.equal(Number(firstWait.created) + Number(duplicateWait.created), 1);
    assert.equal(firstWait.message.messageId, duplicateWait.message.messageId);
    assert.notEqual(firstWait.message.messageId, first.message.messageId);
    const nextWait = await reminder('wait-2');
    assert.equal(nextWait.created, true);
    assert.equal(nextWait.message.replyTo, source.messageId);
    assert.notEqual(nextWait.message.messageId, firstWait.message.messageId);
    assert.equal(await service.getSession(channelId, executor.id), undefined);
    const concurrentSource = (await service.postMessage(owner, channelId, { body: 'Concurrent retry source.' })).message;
    const events: ChannelEvent[] = [];
    const unsubscribe = service.subscribe(event => events.push(event));
    const concurrent = await Promise.all(Array.from({ length: 8 }, (_, index) => service.postMessage(executor, channelId,
      { body: `Retry ${index}`, replyTo: concurrentSource.messageId }, { headReplyTo: concurrentSource.messageId })));
    unsubscribe();
    assert.equal(concurrent.filter(result => result.created).length, 1);
    assert.equal(new Set(concurrent.map(result => result.message.messageId)).size, 1);
    assert.equal(events.filter(event => event.type === 'channel.message.created').length, 1);
    assert.ok(concurrent.every(result => result.message.replyTo === concurrentSource.messageId));
    const other = (await service.createChannel(owner, { title: 'Other', pets: [] })).channel.channelId;
    const foreign = (await service.postMessage(owner, other, { body: 'Elsewhere.' })).message;
    await assert.rejects(service.postMessage(executor, channelId, { body: 'Wrong source', replyTo: foreign.messageId }, { headReplyTo: foreign.messageId }), /does not exist in this Channel/);
    await assert.rejects(service.postMessage(executor, channelId, { body: 'Mismatched', replyTo: source.messageId }, { headReplyTo: 'different' }), /Invalid Head reply/);
    await assert.rejects(service.postMessage(executor, channelId, { body: 'Mixed authority', replyTo: source.messageId }, { ...options, externalRef: 'resident' }), /Invalid Head reply/);
    const stopped = new AbortController(); stopped.abort();
    await assert.rejects(service.postMessage(executor, channelId, { body: 'Canceled', replyTo: source.messageId }, { ...options, signal: stopped.signal }));
    const live = liveByService.get(service)!;
    const retained = new ChannelService({ store, humans, pets: () => live, removePet: async () => {}, petOwner: async () => channelId });
    live.splice(0);
    await assert.rejects(retained.postMessage(executor, channelId, { body: 'Stale Head', replyTo: source.messageId }, options), ChannelAccessError);
    assert.equal((await retained.postMessage(executor, channelId, { body: 'Already accepted resident final' }, { externalRef: 'resident-final' })).created, true);
  }));

  test(`${backend}: guarded Pet replies cannot introduce Pet mentions`, () => withService(async service => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Reply guard' }, ['executor', 'other'])).channel;
    const incoming = await service.postMessage({ kind: 'pet', id: 'other' }, channelId, { body: 'A contribution' });
    const reply = await service.postMessage(executor, channelId, { body: 'Thank you', replyTo: incoming.message.messageId }, { preventPetMentions: true });
    assert.equal(reply.message.replyTo, incoming.message.messageId);
    await assert.rejects(service.postMessage(executor, channelId, {
      body: '[@other](participant:pet:other), please confirm', replyTo: incoming.message.messageId,
    }, { preventPetMentions: true }), /cannot mention a Pet/);
    const history = await service.readContext(owner, channelId);
    assert.deepEqual(history.messages.map(message => message.body), ['A contribution', 'Thank you']);
  }));

  test(`${backend}: human and Pet deliverables persist unchanged and invalid declarations do not create a message`, () => withService(async (service) => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Deliverables' }, ['executor'])).channel;
    const deliverables = [{ uri: 'artifact://workspace/session/report/report.pdf', title: 'Report' },
      { uri: 'https://github.com/example/project/pull/1' }];
    const first = await service.postMessage(owner, channelId, { body: 'Please use these.', deliverables });
    const reply = await service.postMessage(executor, channelId, { body: 'Done.', deliverables }, { externalRef: 'reply' });
    assert.deepEqual(first.message.deliverables, deliverables);
    assert.deepEqual(reply.message.deliverables, deliverables);
    deliverables[0]!.title = 'Changed input';
    assert.equal(first.message.deliverables![0]!.title, 'Report');
    assert.equal((await service.getMessage(channelId, reply.message.messageId))!.deliverables![0]!.title, 'Report');
    const duplicate = await service.postMessage(executor, channelId,
      { body: 'Duplicate', deliverables: [{ uri: 'https://example.com/changed' }] }, { externalRef: 'reply' });
    assert.deepEqual(duplicate.message, reply.message);
    for (const invalid of [null, {}, [{ uri: '' }], [{ uri: 4 }], [{ uri: 'https://example.com', title: 4 }]]) {
      await assert.rejects(service.postMessage(owner, channelId, { body: 'Invalid', deliverables: invalid }));
    }
    const history = await service.readContext(owner, channelId);
    assert.deepEqual(history.messages, [first.message, reply.message]);
  }));

  test(`${backend}: Channel prompt is owned by the Channel, visible to members and can be replaced or cleared`, () => withService(async (service) => {
    const { channel } = await createChannelWithInstances(service, owner, {
      title: 'Team', description: 'Purpose', prompt: '  Work together.\nAsk when uncertain.  ' }, ['executor'], { studio: true });
    assert.equal(channel.prompt, 'Work together.\nAsk when uncertain.');
    assert.equal((await service.readContext(executor, channel.channelId)).channel.prompt, channel.prompt);
    assert.equal((await service.listChannels(owner)).channels[0]?.prompt, channel.prompt);
    await assert.rejects(service.readContext(guest, channel.channelId), ChannelAccessError);
    await assert.rejects(service.updateChannel(guest, channel.channelId, { prompt: 'forged' }), ChannelAccessError);
    const updated = await service.updateChannel(owner, channel.channelId, { prompt: 'Updated instructions' }, { studio: true });
    assert.equal(updated.prompt, 'Updated instructions');
    assert.equal(updated.description, 'Purpose');
    assert.equal((await service.updateChannel(owner, channel.channelId, { prompt: null }, { studio: true })).prompt, undefined);
    assert.equal((await service.updateChannel(owner, channel.channelId, { prompt: '   ' }, { studio: true })).prompt, undefined);
    await assert.rejects(service.updateChannel(owner, channel.channelId, { prompt: 'x'.repeat(50_001) }));
  }));

  test(`${backend}: only Studio authority can set or change a Channel prompt`, () => withService(async (service) => {
    await assert.rejects(service.createChannel(owner, { title: 'Team', prompt: 'Forged', pets: [] }), ChannelAccessError);
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Team', prompt: 'Original' }, ['executor'], { studio: true })).channel;
    await service.addMember(owner, channelId, guest);
    assert.equal((await service.updateChannel(guest, channelId, { title: 'Renamed', description: 'Updated' })).title, 'Renamed');
    await assert.rejects(service.updateChannel(guest, channelId, { title: 'Should not apply', prompt: 'Forged' }), ChannelAccessError);
    await assert.rejects(service.updateChannel(guest, channelId, { prompt: null }), ChannelAccessError);
    await assert.rejects(service.updateChannel(executor, channelId, { prompt: 'Forged' }), ChannelAccessError);
    assert.equal((await service.readContext(owner, channelId)).channel.title, 'Renamed');
    assert.equal((await service.readContext(owner, channelId)).channel.prompt, 'Original');
    await assert.rejects(service.updateChannel(owner, channelId, { prompt: 'Creator update' }), ChannelAccessError);
    await service.removeMember(guest, channelId, owner);
    await assert.rejects(service.updateChannel(owner, channelId, { prompt: 'Former member' }), ChannelAccessError);
    const admin: MemberRef = { kind: 'human', id: 'local' };
    await assert.rejects(service.updateChannel(admin, channelId, { prompt: 'No authority' }), ChannelAccessError);
    assert.equal((await service.updateChannel(admin, channelId, { prompt: 'Studio update' }, { studio: true })).prompt, 'Studio update');
    assert.equal((await service.updateChannel(admin, channelId, { prompt: null }, { studio: true })).prompt, undefined);
    await assert.rejects(service.updateChannel(admin, channelId, { title: 'Other metadata', prompt: 'Mixed' }, { studio: true }), ChannelAccessError);
  }));

  test(`${backend}: Channel workdir is selected by Studio authority once and persists`, () => withService(async (service, store) => {
    await assert.rejects(service.createChannel(owner, { title: 'Forbidden', workdir: '/host/project' }), ChannelAccessError);
    await assert.rejects(service.createChannel(owner, { title: 'Blank', workdir: '   ' }, { studio: true }));
    const { channel } = await service.createChannel(owner, { title: 'Project', workdir: ' project dir ' }, { studio: true });
    assert.equal(channel.workdir, ' project dir ');
    assert.equal((await store.getChannel(channel.channelId))?.workdir, ' project dir ');
    assert.equal((await service.readContext(owner, channel.channelId)).channel.workdir, ' project dir ');
    assert.equal((await service.listChannels(owner)).channels[0]?.workdir, ' project dir ');
    await assert.rejects(service.updateChannel(owner, channel.channelId, { workdir: '/other' }, { studio: true }));
    assert.equal((await store.getChannel(channel.channelId))?.workdir, ' project dir ');
    const fallback = (await service.createChannel(owner, { title: 'Fallback' })).channel;
    assert.equal((await store.getChannel(fallback.channelId))?.workdir, undefined);
  }));

  test(`${backend}: upgrading an existing Channel keeps its messages and does not invent a prompt`, async () => {
    const storage = createStudioStorage(config());
    try {
      const migrations = channelMigrations(storage.dialect);
      const legacy = await storage.open('channel', { '0001_channels': migrations['0001_channels']! });
      await sql`insert into channels (channel_id, title, description, created_by_kind, created_by_id, created_at, updated_at)
        values ('old', 'Existing', 'Preserved', 'human', 'owner', 'then', 'then')`.execute(legacy);
      await sql`insert into channel_members (channel_id, member_kind, member_id, joined_at)
        values ('old', 'human', 'owner', 'then')`.execute(legacy);
      await sql`insert into channel_messages (message_id, channel_id, author_kind, author_id, occurred_at, data)
        values ('old-msg', 'old', 'human', 'owner', 'then', ${JSON.stringify({ body: 'Keep this', mentions: [] })})`.execute(legacy);
      const db = await storage.open<ChannelDatabase>('channel', migrations);
      const service = fixtureService({ store: new KyselyChannelStore(db), humans });
      const context = await service.readContext(owner, 'old');
      assert.equal(context.channel.description, 'Preserved');
      assert.equal(context.channel.prompt, undefined);
      assert.equal(context.channel.workdir, undefined);
      assert.equal(context.messages[0]?.body, 'Keep this');
      assert.equal((await service.updateChannel(owner, 'old', { prompt: 'New prompt' }, { studio: true })).prompt, 'New prompt');
    } finally { await storage.close(); }
  });

  test(`${backend}: retired attachment JSON stays stored while message history and replies remain usable`, async () => {
    const storage = createStudioStorage(config());
    try {
      const db = await storage.open<ChannelDatabase>('channel', channelMigrations(storage.dialect));
      const service = fixtureService({ store: new KyselyChannelStore(db), humans });
      const { channelId } = (await createChannelWithInstances(service, owner, { title: 'History' }, ['executor'])).channel;
      const original = (await service.postMessage(owner, channelId, { body: 'Original question.' })).message;
      const historical = {
        body: 'Historical reply remains visible.', replyTo: original.messageId,
        mentions: [{ participantId: 'pet:executor', label: 'Stored label' }],
        artifacts: [{ uri: 'https://example.test/retained-report', label: '旧报告', version: 'v1' }],
      };
      const rawJson = JSON.stringify(historical, null, 2);
      await db.insertInto('channel_messages').values({
        message_id: 'historical-reply', channel_id: channelId, author_kind: 'human', author_id: owner.id,
        occurred_at: '2026-01-01T00:00:00Z', external_ref: 'legacy-message', data: rawJson,
      }).execute();
      const read = await service.getMessage(channelId, 'historical-reply');
      assert.equal(read?.body, historical.body);
      assert.equal(read?.replyTo, original.messageId);
      assert.deepEqual(read?.author, owner);
      assert.deepEqual(read?.mentions, historical.mentions);
      assert.equal(Object.hasOwn(read!, 'artifacts'), false);
      const context = await service.readContext(owner, channelId);
      assert.deepEqual(context.messages.find(message => message.messageId === 'historical-reply'), read);
      const current = (await service.postMessage(owner, channelId, {
        body: 'A new reply without attachments.', replyTo: 'historical-reply',
      })).message;
      assert.equal(Object.hasOwn(current, 'artifacts'), false);
      const stored = await db.selectFrom('channel_messages').select(['message_id', 'data'])
        .where('channel_id', '=', channelId).execute();
      assert.equal(stored.find(row => row.message_id === 'historical-reply')?.data, rawJson,
        'reading history and posting another message must not rewrite old JSON');
      assert.equal(Object.hasOwn(JSON.parse(stored.find(row => row.message_id === current.messageId)!.data), 'artifacts'), false);
      for (const artifacts of [[], historical.artifacts]) {
        await assert.rejects(service.postMessage(owner, channelId, { body: 'Unsupported old input.', artifacts }));
      }
      assert.equal((await service.readContext(owner, channelId)).messages.length, 3);
    } finally { await storage.close(); }
  });

  test(`${backend}: a Channel starts with its creator and acquires only newly owned Pet instances, and lists only for its members`, () => withService(async (service) => {
    const { channel, members } = await createChannelWithInstances(service, owner, { title: 'Release', description: 'Ship 1.0' }, ['executor']);
    assert.equal(channel.title, 'Release');
    assert.deepEqual(channel.createdBy, owner);
    assert.deepEqual(members.map(member => [member.participantId, member.label]), [['human:owner', 'owner'], ['pet:executor', 'Executor']]);
    assert.deepEqual((await service.createChannel(guest, { title: 'No pets field' })).members.map(member => member.participantId), ['human:guest']);
    await assert.rejects(service.createChannel(owner, { title: 'Unknown', pets: ['ghost'] }));
    await assert.rejects(service.createChannel(owner, { title: 'Old shape', goal: 'g', scope: 's', pets: [] }));
    const second = (await service.createChannel(owner, { title: 'Second', pets: [] })).channel;
    await service.createChannel(guest, { title: 'Guest only', pets: [] });

    const first = await service.listChannels(owner, { limit: 1 });
    assert.deepEqual(first.channels.map(item => item.channelId), [channel.channelId]);
    assert.equal(first.hasMore, true);
    assert.deepEqual((await service.listChannels(owner, { after: first.nextAfter })).channels.map(item => item.channelId), [second.channelId]);
    assert.deepEqual((await service.listChannels(executor)).channels.map(item => item.channelId), [channel.channelId]);

    const updated = await service.updateChannel(owner, channel.channelId, { description: null });
    assert.equal(updated.description, undefined);
    assert.equal(updated.title, 'Release');
  }));

  test(`${backend}: only current members read, speak and manage members; leaving keeps history and rejoining restores access`, () => withService(async (service) => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Release' }, ['executor'])).channel;
    await assert.rejects(service.readContext(guest, channelId), ChannelAccessError);
    await assert.rejects(service.postMessage(guest, channelId, { body: 'hi' }), ChannelAccessError);
    await assert.rejects(service.addMember(guest, channelId, guest), ChannelAccessError);
    await assert.rejects(service.readContext(owner, 'missing'), ChannelNotFoundError);
    await assert.rejects(service.addMember(owner, channelId, { kind: 'pet', id: 'ghost' }));
    await assert.rejects(service.addMember(owner, channelId, { kind: 'human', id: 'stranger' }), /Unknown Studio client/);
    await assert.rejects(service.addMember(owner, channelId, { kind: 'human', id: 'retired' }), /Unknown Studio client/);

    const events: string[] = [];
    service.subscribe(event => events.push(event.type));
    assert.equal((await service.addMember(owner, channelId, guest)).participantId, 'human:guest');
    await service.addMember(owner, channelId, guest);
    const { message } = await service.postMessage(guest, channelId, { body: 'Joined.' });
    await service.removeMember(owner, channelId, guest);
    await service.removeMember(owner, channelId, guest);
    await assert.rejects(service.readContext(guest, channelId), ChannelAccessError);
    assert.deepEqual((await service.readContext(owner, channelId)).messages.map(item => item.messageId), [message.messageId]);
    assert.deepEqual((await service.listMembers(owner, channelId)).map(member => member.participantId), ['human:owner', 'pet:executor']);
    await service.addMember(owner, channelId, guest);
    assert.equal((await service.readContext(guest, channelId)).messages.length, 1);
    // A human's label is the Studio client's current label.
    clients.set('guest', 'Guest');
    try {
      assert.deepEqual((await service.listMembers(owner, channelId)).map(member => member.label), ['owner', 'Guest', 'Executor']);
    } finally { clients.set('guest', 'guest'); }
    assert.deepEqual(events, ['channel.member.joined', 'channel.message.created', 'channel.member.left', 'channel.member.joined']);
  }));

  test(`${backend}: the last human member cannot be removed, and Studio authority manages any Channel`, () => withService(async (service) => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Release' }, ['executor'])).channel;
    await service.createChannel(guest, { title: 'Guest only', pets: [] });
    // The only human can neither be removed nor leave; a Pet can.
    await assert.rejects(service.removeMember(owner, channelId, owner), ChannelLastHumanError);
    await service.removeMember(owner, channelId, executor);
    await service.addMember(owner, channelId, guest);
    await service.removeMember(guest, channelId, owner);
    await assert.rejects(service.removeMember(guest, channelId, guest), ChannelLastHumanError);
    await assert.rejects(service.readContext(owner, channelId), ChannelAccessError);

    // Without membership only Studio authority may list, inspect and repair a Channel.
    const local: MemberRef = { kind: 'human', id: 'local' };
    await assert.rejects(service.addMember(local, channelId, owner), ChannelAccessError);
    await assert.rejects(service.listMembers(local, channelId), ChannelAccessError);
    assert.deepEqual((await service.listChannels(local, {}, { all: true })).channels, [], 'all needs Studio authority');
    assert.deepEqual((await service.listChannels(local, {}, { studio: true, all: true })).channels.map(item => item.title), ['Release', 'Guest only']);
    assert.deepEqual((await service.listMembers(local, channelId, { studio: true })).map(member => member.participantId), ['human:guest']);
    await service.addMember(local, channelId, owner, { studio: true });
    await service.removeMember(local, channelId, guest, { studio: true });
    await assert.rejects(service.removeMember(local, channelId, owner, { studio: true }), ChannelLastHumanError);
    assert.equal((await service.readContext(owner, channelId)).members.length, 1);
    await assert.rejects(service.readContext(local, channelId), ChannelAccessError, 'managing is not reading');
  }));

  test(`${backend}: messages keep their author as stored, resolve mentions against current members and reject cross-Channel or spoofed input`, () => withService(async (service) => {
    const a = (await createChannelWithInstances(service, owner, { title: 'A' }, ['executor'])).channel.channelId;
    const b = (await createChannelWithInstances(service, owner, { title: 'B' }, ['executor-b'])).channel.channelId;
    const { message } = await service.postMessage(owner, a, { body: 'Please [@Executor](participant:pet:executor) check.' });
    assert.deepEqual(message.author, owner);
    assert.deepEqual(message.mentions, [{ participantId: 'pet:executor', label: 'Executor' }]);
    const before = await service.readContext(owner, b);
    for (const input of [
      { body: 'reply', replyTo: message.messageId },
      { body: 'spoof', author: executor },
      { body: 'spoof', channelId: a },
      { body: '   ' },
      { body: 'old', mentions: [{ petId: 'executor' }] },
      { body: '[@Reviewer](participant:pet:reviewer) not a member' },
    ]) await assert.rejects(service.postMessage(owner, b, input), JSON.stringify(input));
    assert.deepEqual(await service.readContext(owner, b), before);
    for (const page of [{ limit: 0 }, { limit: 201 }, { after: -1 }, { after: 1.5 }]) {
      await assert.rejects(service.readContext(owner, a, page));
    }
  }));

  test(`${backend}: a Pet message is idempotent by its external id and keeps a reply whose mention cannot be resolved`, () => withService(async (service) => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'A' }, ['executor'])).channel;
    const first = await service.postMessage(executor, channelId, { body: 'Done. [@Owner](participant:human:owner)' }, { externalRef: 'session-message-1' });
    assert.equal(first.created, true);
    assert.deepEqual(first.message.mentions, [{ participantId: 'human:owner', label: 'owner' }]);
    const again = await service.postMessage(executor, channelId, { body: 'Done again' }, { externalRef: 'session-message-1' });
    assert.equal(again.created, false);
    assert.deepEqual(again.message, first.message);
    // The same external id from another author is a different message.
    assert.equal((await service.postMessage(owner, channelId, { body: 'Mine' }, { externalRef: 'session-message-1' })).created, true);

    const lost = await service.postMessage(executor, channelId, { body: 'Over to [@Reviewer](participant:pet:reviewer).' }, { externalRef: 'session-message-2' });
    assert.equal(lost.created, true);
    assert.deepEqual(lost.message.mentions, []);
    assert.match(lost.mentionError ?? '', /pet:reviewer/);
    assert.equal((await service.readContext(owner, channelId)).messages.length, 3);
  }));

  test(`${backend}: live message subscribers are independent, removable and do not replay`, { timeout: 10_000 }, () => withService(async (service) => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Live' }, ['executor'])).channel;
    // Posting with no listeners is valid and does not queue a future event.
    const earlier = await service.postMessage(owner, channelId, { body: 'Before subscription' });
    const calls: string[] = [];
    const observed: Array<{ author: MemberRef; body: string }> = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const removeThrower = service.subscribe(event => {
      if (event.type !== 'channel.message.created') return;
      calls.push(`throw:${event.payload.body}`);
      event.payload.body = 'modified by listener';
      throw new Error('synchronous subscriber failure');
    });
    const removeRejecter = service.subscribe(async event => {
      if (event.type !== 'channel.message.created') return;
      calls.push(`reject:${event.payload.body}`);
      throw new Error('asynchronous subscriber failure');
    });
    const removePending = service.subscribe(event => {
      if (event.type === 'channel.message.created') calls.push(`pending:${event.payload.body}`);
      return pending;
    });
    const removeObserver = service.subscribe(event => {
      if (event.type !== 'channel.message.created') return;
      calls.push(`observe:${event.payload.body}`);
      observed.push({ author: event.payload.author, body: event.payload.body });
    });

    // The unresolved listener must not hold up either the write or other listeners.
    const human = await service.postMessage(owner, channelId, { body: 'Human' });
    removeThrower();
    removeRejecter();
    removePending();
    const pet = await service.postMessage(executor, channelId, { body: 'Pet' }, { externalRef: 'pet-output' });
    const duplicate = await service.postMessage(executor, channelId, { body: 'Duplicate' }, { externalRef: 'pet-output' });
    removeObserver();
    removeObserver(); // Unsubscription is idempotent.
    const after = await service.postMessage(owner, channelId, { body: 'After unsubscribe' });
    release();

    assert.equal(duplicate.created, false);
    assert.deepEqual(duplicate.message, pet.message);
    assert.deepEqual(calls, ['throw:Human', 'reject:Human', 'pending:Human', 'observe:Human', 'observe:Pet']);
    assert.deepEqual(observed, [{ author: owner, body: 'Human' }, { author: executor, body: 'Pet' }]);
    assert.deepEqual((await service.readContext(owner, channelId)).messages.map(message => message.messageId),
      [earlier.message.messageId, human.message.messageId, pet.message.messageId,
        after.message.messageId]);
  }));

  test(`${backend}: unsubscribe stops a not-yet-started callback, even when it is resubscribed`, () => withService(async service => {
    const { channelId } = (await service.createChannel(owner, { title: 'Snapshot' })).channel;
    const calls: string[] = [];
    let removeSecond = () => {};
    let added = false;
    const second = (event: ChannelEvent) => {
      if (event.type === 'channel.message.created') calls.push(`second:${event.payload.body}`);
    };
    service.subscribe(event => {
      if (event.type !== 'channel.message.created') return;
      calls.push(`first:${event.payload.body}`);
      removeSecond();
      if (!added) {
        added = true;
        service.subscribe(second);
      }
    });
    removeSecond = service.subscribe(second);
    await service.postMessage(owner, channelId, { body: 'one' });
    await service.postMessage(owner, channelId, { body: 'two' });
    assert.deepEqual(calls, ['first:one', 'first:two', 'second:two']);
  }));

  test(`${backend}: a reader starts from the newest page, reads back with before and on with after`, () => withService(async (service) => {
    const a = (await service.createChannel(owner, { title: 'A', pets: [] })).channel.channelId;
    const b = (await service.createChannel(owner, { title: 'B', pets: [] })).channel.channelId;
    const empty = await service.readContext(owner, a);
    assert.deepEqual([empty.messages, empty.nextAfter, empty.hasMore, empty.hasEarlier], [[], 0, false, false]);
    const posted = [];
    for (let index = 0; index < 5; index += 1) {
      posted.push((await service.postMessage(owner, a, { body: `m${index}` })).message);
      // Another Channel's messages share the sequence and must not leak into this one's cursors.
      await service.postMessage(owner, b, { body: `other ${index}` });
    }
    const bodies = (page: { messages: Array<{ body: string }> }) => page.messages.map(message => message.body);
    const newest = await service.readContext(owner, a, { limit: 2 });
    assert.deepEqual(bodies(newest), ['m3', 'm4']);
    assert.deepEqual([newest.hasMore, newest.hasEarlier, newest.nextAfter, newest.nextBefore],
      [false, true, posted[4]!.sequence, posted[3]!.sequence]);
    const earlier = await service.readContext(owner, a, { before: newest.nextBefore, limit: 2 });
    assert.deepEqual([bodies(earlier), earlier.hasEarlier, earlier.hasMore], [['m1', 'm2'], true, true]);
    const oldest = await service.readContext(owner, a, { before: earlier.nextBefore, limit: 2 });
    assert.deepEqual([bodies(oldest), oldest.hasEarlier], [['m0'], false]);
    // A reader holding the newest page asks only for what came after it.
    const later = (await service.postMessage(owner, a, { body: 'm5' })).message;
    const next = await service.readContext(owner, a, { after: newest.nextAfter });
    assert.deepEqual([bodies(next), next.hasMore, next.hasEarlier, next.nextAfter], [['m5'], false, true, later.sequence]);
    const none = await service.readContext(owner, a, { after: next.nextAfter });
    assert.deepEqual([none.messages, none.nextAfter, none.hasMore], [[], later.sequence, false]);
    for (const page of [{ after: 1, before: 9 }, { before: 0 }, { before: 1.5 }]) {
      await assert.rejects(service.readContext(owner, a, page), JSON.stringify(page));
    }
  }));

  test(`${backend}: commit precedes notification; a failed write rolls back and emits nothing; observer failures do not undo it`, async () => {
    let failNext = false;
    // Fails after the row is written, inside the transaction, so only a rollback can remove it.
    const failing = (store: ChannelStore): ChannelStore => Object.assign(Object.create(store) as ChannelStore, {
      transaction: <T>(work: (inner: ChannelStore) => Promise<T>) => store.transaction(inner => work(failing(inner))),
      appendMessage: async (row: Parameters<ChannelStore['appendMessage']>[0]) => {
        const saved = await store.appendMessage(row);
        if (failNext) throw new Error('disk simulation');
        return saved;
      },
    });
    await withService(async (service, store) => {
      const { channelId } = (await service.createChannel(owner, { title: 'A', pets: [] })).channel;
      const seen: Array<Promise<boolean>> = [];
      service.subscribe((event) => {
        if (event.type !== 'channel.message.created') return;
        seen.push(store.getMessage(channelId, event.payload.messageId).then(Boolean));
      });
      failNext = true;
      await assert.rejects(service.postMessage(owner, channelId, { body: 'fails' }), /disk simulation/);
      failNext = false;
      assert.deepEqual((await store.readMessages(channelId, { after: 0, limit: 10 })).items, []);
      assert.equal(seen.length, 0);

      const remove = service.subscribe(() => { throw new Error('notification failure'); });
      const { message } = await service.postMessage(owner, channelId, { body: 'committed' });
      remove();
      assert.deepEqual(await Promise.all(seen), [true]);
      assert.deepEqual(await service.getMessage(channelId, message.messageId), message);
    }, failing);
  });

  test(`${backend}: human labels come from Studio clients in the same database without blocking Channel transactions`, async () => {
    const storage = createStudioStorage(config());
    try {
      const clientDb = await storage.open<ClientDatabase>('studio', clientMigrations);
      const clients = new StudioClients(async () => new KyselyClientStore(clientDb));
      await clients.ensure({ clientId: 'owner', label: 'Owner' });
      await clients.create({ clientId: 'guest', label: 'Guest' });
      const store = new KyselyChannelStore(await storage.open<ChannelDatabase>('channel', channelMigrations(storage.dialect)));
      const service = fixtureService({ store, humans: async (id) => {
        const client = await clients.get(id);
        return client && { label: client.label, active: !client.revokedAt };
      } });
      const { channel, members } = await createChannelWithInstances(service, owner, { title: 'A' }, ['executor']);
      assert.deepEqual(members.map(member => member.label), ['Owner', 'Executor']);
      assert.equal((await service.addMember(owner, channel.channelId, guest)).label, 'Guest');
      const { message } = await service.postMessage(owner, channel.channelId, { body: 'Hi [@g](participant:human:guest)' });
      assert.deepEqual(message.mentions, [{ participantId: 'human:guest', label: 'Guest' }]);
      await clients.revoke('guest');
      await service.removeMember(owner, channel.channelId, guest);
      await assert.rejects(service.addMember(owner, channel.channelId, guest), /Unknown Studio client/);
    } finally { await storage.close(); }
  });

  test(`${backend}: a session reservation is made once per (Channel, Pet), unique per Pet session, and normalizes Channel ids`, () => withService(async (service) => {
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'A' }, ['executor'])).channel;
    const [binding, same] = await Promise.all([
      service.reserveSession(` \t${channelId}\n `, 'executor', () => 'executor:12345678'),
      service.reserveSession(channelId, 'executor', () => 'executor:87654321'),
    ]);
    assert.deepEqual(same, binding);
    assert.equal(binding.registered, false);
    assert.equal((await service.confirmSession(binding)).registered, true);
    assert.equal((await service.getSession(channelId, 'executor'))?.registered, true);
    assert.deepEqual(await service.listSessions(owner, channelId), [{ ...binding, registered: true }]);
    await assert.rejects(service.listSessions(guest, channelId), ChannelAccessError);
    await assert.rejects(service.confirmSession({ ...binding, sessionId: 'executor:other' }), /binding changed/);
    const other = (await createChannelWithInstances(service, owner, { title: 'B' }, ['executor-b'])).channel.channelId;
    await assert.rejects(service.reserveSession(other, 'executor', () => binding.sessionId));
  }));
}

// PGlite above has one session, so it cannot show races between connections.
// With PINPAWO_TEST_POSTGRES_URL (a server where the user may create
// databases), this runs on a fresh database with a real connection pool.
const postgresUrl = process.env.PINPAWO_TEST_POSTGRES_URL;
test('postgres server: concurrent removals cannot remove every human', { skip: !postgresUrl && 'PINPAWO_TEST_POSTGRES_URL is not set' }, async () => {
  const { default: pg } = await import('pg');
  const database = `channel_test_${process.pid}_${Date.now()}`;
  const admin = new pg.Client({ connectionString: postgresUrl });
  await admin.connect();
  await admin.query(`create database ${database}`);
  const url = new URL(postgresUrl!);
  url.pathname = '/' + database;
  const storage = createStudioStorage({ kind: 'postgres', pool: new pg.Pool({ connectionString: url.href, max: 4 }) });
  try {
    const store = new KyselyChannelStore(await storage.open<ChannelDatabase>('channel', channelMigrations(storage.dialect)));
    const service = fixtureService({ store, humans });
    const { channelId } = (await createChannelWithInstances(service, owner, { title: 'Race' }, ['executor'])).channel;
    await service.addMember(owner, channelId, guest);
    // Hold each removal after it reads the members until the other has read
    // them too (or is blocked from reading), so both decide on the same count.
    let arrived = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((resolve) => { release = resolve; });
    const racing: ChannelStore = Object.create(store, {
      transaction: { value: <T>(work: (inner: ChannelStore) => Promise<T>) => store.transaction(inner => work(Object.create(inner, {
        listMembers: { value: async (id: string) => {
          const rows = await inner.listMembers(id);
          if (++arrived === 2) release();
          await Promise.race([bothRead, new Promise(resolve => setTimeout(resolve, 500))]);
          return rows;
        } },
      }))) },
    });
    const racer = fixtureService({ store: racing, humans });
    const results = await Promise.allSettled([
      racer.removeMember(owner, channelId, owner, { studio: true }),
      racer.removeMember(owner, channelId, guest, { studio: true }),
    ]);
    assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected']);
    assert.ok((results.find(result => result.status === 'rejected') as PromiseRejectedResult).reason instanceof ChannelLastHumanError);
    const left = (await store.listMembers(channelId)).filter(member => !member.leftAt);
    assert.equal(left.filter(member => member.kind === 'human').length, 1);
  } finally {
    await storage.close();
    await admin.query(`drop database if exists ${database}`);
    await admin.end();
  }
});
