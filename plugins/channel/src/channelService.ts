import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parseDeliverables } from '@pinpawo/agent-contracts';
import { initialReplySummary, validReplySummary } from './channelReplyPreview';
import { channelMentionSchema, channelParticipantId, parseChannelMentions, type ChannelParticipant } from './channelParticipants';
import type {
  ChannelJoinRequestRow, ChannelMemberRow, ChannelMention, ChannelMessageRow, ChannelRow, ChannelSessionRow, ChannelStore, MemberRef,
} from './store/channelStore';

const identifier = z.string().trim().min(1).max(256);
export const memberRefSchema = z.object({ kind: z.enum(['human', 'pet']), id: identifier }).strict();
export const channelCreateSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(50_000).optional(),
  prompt: z.string().trim().max(50_000).optional(),
  workdir: z.string().min(1).max(4096).refine(value => value.trim().length > 0).optional(),
  /** The Pets that join with the creator. Required: no Pet joins implicitly. */
  pets: z.array(identifier).max(0).default([]),
}).strict();
export const channelUpdateSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(50_000).nullable().optional(),
  prompt: z.string().trim().max(50_000).nullable().optional(),
}).strict();
export const channelDeliverablesSchema = z.unknown().transform((value, context) => {
  try { return parseDeliverables(value); }
  catch (error) {
    context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : 'Invalid deliverables.' });
    return z.NEVER;
  }
});
export const channelMessageSchema = z.object({
  body: z.string().trim().min(1).max(100_000),
  replyTo: identifier.optional(),
  mentions: z.array(channelMentionSchema).max(100).default([]),
  deliverables: channelDeliverablesSchema.optional(),
}).strict();
// Leading indentation and trailing newlines can be significant Markdown.
const completedMessageSchema = channelMessageSchema.extend({
  body: z.string().max(100_000).refine(text => !!text.trim()),
});
export const channelPageSchema = z.object({
  after: z.number().int().nonnegative().safe().default(0),
  limit: z.number().int().min(1).max(200).default(50),
}).strict();
/** A page of a Channel's messages: the newest by default, newer than `after`, or older than `before`. */
export const channelMessagePageSchema = z.object({
  after: z.number().int().nonnegative().safe().optional(),
  before: z.number().int().positive().safe().optional(),
  limit: z.number().int().min(1).max(200).default(50),
}).strict();

export type ChannelMessage = Omit<ChannelMessageRow, 'authority'>;

// Keep the deduplication key and the server's evidence off every public path,
// including committed events, context pages, quotes and channel_read_context.
function publicMessage({ authority: _authority, ...message }: ChannelMessageRow): ChannelMessage {
  const marker = `head-reply:${message.replyTo}:review:`;
  if (message.externalRef?.startsWith(marker)) message.externalRef = marker;
  return message;
}
export type ChannelSessionBinding = ChannelSessionRow;
export type ChannelMember = ChannelParticipant & { joinedAt: string };
/**
 * `studio`: the caller holds the Studio's own authority (the local Host
 * token). It may list every Channel and manage any Channel's members or
 * prompt without being a member, so a Channel can always be recovered.
 */
export type ChannelManageAccess = { studio?: boolean; confirmStop?: boolean };
export type ChannelEvent =
  | { type: 'channel.created'; payload: { channel: ChannelRow; members: ChannelMember[] } }
  | { type: 'channel.updated'; payload: { channel: ChannelRow } }
  | { type: 'channel.dissolved'; payload: { channelId: string } }
  | { type: 'channel.member.joined' | 'channel.member.left'; payload: { channelId: string; member: MemberRef; actor: MemberRef } }
  | { type: 'channel.message.created'; payload: ChannelMessage };

/** The actor is not a current member of an existing Channel. */
export class ChannelAccessError extends Error {}
export class ChannelNotFoundError extends Error {}

export function isChannelCreator(channel: ChannelRow, actor: MemberRef): boolean {
  return actor.kind === 'human' && channel.createdBy.kind === 'human' && channel.createdBy.id === actor.id;
}
/** Removing this member would leave the Channel without a human. */
export class ChannelLastHumanError extends Error {}

export type ChannelServiceOptions = {
  store: ChannelStore;
  /** The Studio's Pets; only these can join. */
  pets: () => Array<{ petId: string; name: string; channelId: string; createdAt: string }>;
  /** Permanent removal is the Pet registry's lifecycle, never a membership-row edit. */
  removePet: (petId: string, options?: { confirmStop?: boolean }) => Promise<unknown>;
  /** Immutable owner, including closed records, for trusted resident reply persistence. */
  petOwner?: (petId: string) => Promise<string | undefined>;
  /** A Studio client by id; only active clients can be added as human members. */
  humans: (clientId: string) => Promise<{ label: string | null; active: boolean } | undefined>;
};

/**
 * Channel rules over a ChannelStore: membership decides who may read, speak,
 * be addressed and manage members. Human admission belongs to the creator;
 * the last human member cannot be removed. Who may call at all is Studio's decision.
 * Notifications are best effort after commit, not a durable delivery guarantee.
 * There is no replay for listeners that were absent when an event was published.
 */
export class ChannelService {
  readonly store: ChannelStore;
  private readonly pets: ChannelServiceOptions['pets'];
  private readonly removePet: ChannelServiceOptions['removePet'];
  private readonly petOwner: ChannelServiceOptions['petOwner'];
  private readonly humans: ChannelServiceOptions['humans'];
  private readonly dissolving = new Set<string>();
  private readonly listeners = new Set<{ listener: (event: ChannelEvent) => unknown; active: boolean }>();
  private readonly summaryListeners = new Set<(channelId: string, messageId: string) => void>();

  constructor(options: ChannelServiceOptions) {
    this.store = options.store;
    this.pets = options.pets;
    this.humans = options.humans;
    this.removePet = options.removePet;
    this.petOwner = options.petOwner;
  }

  /**
   * Subscribe to live committed changes. A publication invokes a snapshot of
   * listeners in registration order. A new subscription starts with the next
   * publication; unsubscribing prevents any callback that has not started,
   * including one in the current publication. Listeners get separate event copies. Their
   * returned promises are not awaited, so completion order is not guaranteed
   * and consecutive publications may overlap. Concurrent writes have no
   * guaranteed publication order. Missed events are not replayed.
   */
  subscribe(listener: (event: ChannelEvent) => unknown): () => void {
    const subscription = { listener, active: true };
    this.listeners.add(subscription);
    return () => {
      subscription.active = false;
      this.listeners.delete(subscription);
    };
  }
  private publish(event: ChannelEvent): void {
    for (const subscription of [...this.listeners]) {
      if (!subscription.active) continue;
      try {
        Promise.resolve(subscription.listener(structuredClone(event))).catch(error => {
          console.error('[channel] committed change notification failed:', error);
        });
      }
      catch (error) { console.error('[channel] committed change notification failed:', error); }
    }
  }

  isDissolving(channelId: string): boolean { return this.dissolving.has(channelId); }

  private async requireChannel(store: ChannelStore, channelId: string, allowDissolving = false): Promise<ChannelRow> {
    const id = identifier.parse(channelId);
    if (!allowDissolving && this.isDissolving(id)) throw new Error('This Channel is being dissolved.');
    const channel = await store.getChannel(id);
    if (!channel) throw new ChannelNotFoundError(`Unknown Channel "${id}".`);
    return channel;
  }
  private async requireMemberIn(store: ChannelStore, channelId: string, member: MemberRef): Promise<ChannelRow> {
    const channel = await this.requireChannel(store, channelId);
    const row = (await this.memberRows(store, channel.channelId)).find(item => item.kind === member.kind && item.id === member.id);
    if (!row || row.leftAt) throw new ChannelAccessError(`${member.kind}:${member.id} is not a member of Channel "${channel.channelId}".`);
    return channel;
  }
  /** The Channel, if the actor belongs to it or acts with Studio authority. */
  private requireManagerIn(store: ChannelStore, channelId: string, actor: MemberRef, access: ChannelManageAccess): Promise<ChannelRow> {
    return access.studio ? this.requireChannel(store, channelId) : this.requireMemberIn(store, channelId, actor);
  }
  /** The Channel, if `member` currently belongs to it. */
  requireMember(channelId: string, member: MemberRef): Promise<ChannelRow> {
    return this.requireMemberIn(this.store, channelId, member);
  }
  private requirePet(petId: string, channelId: string) {
    const pet = this.pets().find(pet => pet.petId === petId);
    if (!pet || pet.channelId !== channelId) throw new Error(`Pet "${petId}" is not an instance in Channel "${channelId}". Create a separate instance from its definition.`);
    return pet;
  }
  private async requireJoinable(member: MemberRef, channelId: string): Promise<void> {
    if (member.kind === 'pet') { this.requirePet(member.id, channelId); return; }
    if (!(await this.humans(member.id))?.active) throw new Error(`Unknown Studio client "${member.id}".`);
  }
  /** Pet membership is solely a projection of the registry's immutable owner. */
  private async memberRows(store: ChannelStore, channelId: string): Promise<ChannelMemberRow[]> {
    const humans = (await store.listMembers(channelId)).filter(row => row.kind === 'human');
    const pets = this.pets().filter(pet => pet.channelId === channelId).map(pet => ({
      channelId, kind: 'pet' as const, id: pet.petId, joinedAt: pet.createdAt,
    }));
    return [...humans, ...pets];
  }
  /**
   * Labels of these humans, read when shown so a renamed client shows its
   * current name. Never call inside a store transaction: the client lookup
   * is another query, and on SQLite's single connection it would wait for
   * the transaction forever.
   */
  private async humanLabels(rows: MemberRef[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.filter(row => row.kind === 'human').map(row => row.id))];
    const labels = await Promise.all(ids.map(async id => [id, (await this.humans(id))?.label ?? id] as const));
    return new Map(labels);
  }
  private memberView(row: ChannelMemberRow, humans: Map<string, string>): ChannelMember {
    const label = row.kind === 'pet' ? this.pets().find(pet => pet.petId === row.id)?.name ?? row.id : humans.get(row.id) ?? row.id;
    return { participantId: channelParticipantId(row.kind, row.id), kind: row.kind, id: row.id, label, joinedAt: row.joinedAt };
  }
  /** Current members of a Channel, with human labels read before any transaction began. */
  private async membersIn(store: ChannelStore, channelId: string, humans: Map<string, string>): Promise<ChannelMember[]> {
    return (await this.memberRows(store, channelId)).filter(row => !row.leftAt).map(row => this.memberView(row, humans));
  }
  /** Current members, as messages address them. */
  async members(channelId: string): Promise<ChannelMember[]> {
    const rows = (await this.memberRows(this.store, channelId)).filter(row => !row.leftAt);
    const labels = await this.humanLabels(rows);
    return rows.map(row => this.memberView(row, labels));
  }

  async createChannel(actor: MemberRef, input: unknown, access: ChannelManageAccess = {}): Promise<{ channel: ChannelRow; members: ChannelMember[] }> {
    const value = channelCreateSchema.parse(input);
    if (value.prompt && !access.studio) throw new ChannelAccessError('Only Studio authority may set a Channel prompt.');
    if (value.workdir !== undefined && !access.studio) throw new ChannelAccessError('Only Studio authority may set a Channel workdir.');
    const creator = memberRefSchema.parse(actor);
    if (creator.kind !== 'human') throw new ChannelAccessError('Only a human may create a Channel; a Pet instance already has its owner.');
    const labels = await this.humanLabels([creator]);
    const now = new Date().toISOString();
    const channel: ChannelRow = {
      channelId: randomUUID(), title: value.title, ...(value.description ? { description: value.description } : {}),
      ...(value.prompt ? { prompt: value.prompt } : {}),
      ...(value.workdir !== undefined ? { workdir: value.workdir } : {}),
      createdBy: creator, createdAt: now, updatedAt: now,
    };
    const result = await this.store.transaction(async (store) => {
      await store.createChannel(channel);
      for (const member of [creator]) {
        await store.upsertMember({ channelId: channel.channelId, ...member, joinedAt: now });
      }
      return { channel, members: await this.membersIn(store, channel.channelId, labels) };
    });
    this.publish({ type: 'channel.created', payload: result });
    return result;
  }

  async updateChannel(actor: MemberRef, channelId: string, input: unknown, access: ChannelManageAccess = {}): Promise<ChannelRow> {
    const patch = channelUpdateSchema.parse(input);
    const channel = await this.store.transaction(async (store) => {
      // Studio authority may recover the shared prompt without membership.
      // Editing other metadata still requires membership, including mixed patches.
      const current = access.studio && patch.prompt !== undefined && patch.title === undefined && patch.description === undefined
        ? await this.requireChannel(store, channelId)
        : await this.requireMemberIn(store, channelId, actor);
      if (patch.prompt !== undefined && !access.studio) throw new ChannelAccessError('Only Studio authority may update a Channel prompt.');
      await store.updateChannel(current.channelId, {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.description !== undefined ? { description: patch.description || null } : {}),
        ...(patch.prompt !== undefined ? { prompt: patch.prompt || null } : {}),
        updatedAt: new Date().toISOString(),
      });
      return (await store.getChannel(current.channelId))!;
    });
    this.publish({ type: 'channel.updated', payload: { channel } });
    return channel;
  }

  /** The actor's Channels; with `all` and Studio authority, every Channel. */
  async listChannels(actor: MemberRef, page: unknown = {}, access: ChannelManageAccess & { all?: boolean } = {}): Promise<{ channels: ChannelRow[]; nextAfter: number; hasMore: boolean }> {
    const filter = access.all && access.studio ? {} : actor.kind === 'pet'
      ? { channelId: this.pets().find(pet => pet.petId === actor.id)?.channelId ?? '' }
      : { member: memberRefSchema.parse(actor) };
    const { items, ...rest } = await this.store.listChannels(filter, channelPageSchema.parse(page));
    return { channels: items, ...rest };
  }

  async readContext(actor: MemberRef, channelId: string, page: unknown = {}) {
    const { after, before, limit } = channelMessagePageSchema.parse(page);
    if (after !== undefined && before !== undefined) {
      throw new z.ZodError([{ code: 'custom', path: ['before'], message: 'Read after or before a message, not both.' }]);
    }
    const channel = await this.requireMember(channelId, actor);
    const range = after !== undefined ? { after, limit } : { ...(before !== undefined ? { before } : {}), limit };
    const { items, ...rest } = await this.store.readMessages(channel.channelId, range);
    const messages = items.map(publicMessage);
    // Keep display text out of channel_read_context and Head history.
    if (actor.kind === 'pet') for (const message of messages) delete message.summary;
    return { channel, members: await this.members(channel.channelId), messages, ...rest };
  }

  async listMembers(actor: MemberRef, channelId: string, access: ChannelManageAccess = {}): Promise<ChannelMember[]> {
    return this.members((await this.requireManagerIn(this.store, channelId, actor, access)).channelId);
  }

  private async requireCreatorIn(store: ChannelStore, channelId: string, actor: MemberRef): Promise<ChannelRow> {
    const channel = await this.requireMemberIn(store, channelId, actor);
    if (!isChannelCreator(channel, actor)) {
      throw new ChannelAccessError('Only the Channel creator may admit people.');
    }
    return channel;
  }

  private async activeApplicant(clientId: string) {
    const profile = await this.humans(clientId);
    if (!profile?.active || profile.label === null) {
      throw new ChannelAccessError('An active profile with a display name is required to join a Channel.');
    }
    return profile.label;
  }

  private async joinRequestView(row: ChannelJoinRequestRow) {
    const profile = await this.humans(row.clientId);
    return { ...row, displayName: profile?.label ?? row.clientId };
  }

  async listJoinRequests(actor: MemberRef, channelId?: string) {
    if (actor.kind !== 'human') throw new ChannelAccessError('Only humans may use join requests.');
    const rows = channelId === undefined ? await this.store.listJoinRequests({ clientId: actor.id })
      : await this.store.transaction(async store => {
        await this.requireCreatorIn(store, channelId, actor);
        return store.listJoinRequests({ channelId });
      });
    return Promise.all(rows.map(row => this.joinRequestView(row)));
  }

  async applyToJoin(actor: MemberRef, channelId: string) {
    if (actor.kind !== 'human') throw new ChannelAccessError('Only humans may apply to join.');
    const displayName = await this.activeApplicant(actor.id);
    const channel = await this.requireChannel(this.store, channelId);
    if (channel.createdBy.kind !== 'human' || !(await this.humans(channel.createdBy.id))?.active) {
      throw new ChannelAccessError('This Channel cannot accept applications right now.');
    }
    const row = await this.store.transaction(async store => {
      await store.lockChannel(channelId);
      const members = await store.listMembers(channelId);
      if (!members.some(member => member.kind === 'human' && member.id === channel.createdBy.id && !member.leftAt)) {
        throw new ChannelAccessError('This Channel cannot accept applications right now.');
      }
      if (members.some(member => member.kind === 'human' && member.id === actor.id && !member.leftAt)) {
        throw new Error('You are already a member of this Channel.');
      }
      const existing = await store.getJoinRequest(channelId, actor.id);
      if (existing?.status === 'pending') return existing;
      const next: ChannelJoinRequestRow = { requestId: randomUUID(), channelId, clientId: actor.id, status: 'pending' };
      await store.upsertJoinRequest(next);
      return next;
    });
    return { ...row, displayName };
  }

  async withdrawJoinRequest(actor: MemberRef, channelId: string, requestId: string) {
    if (actor.kind !== 'human') throw new ChannelAccessError('Only humans may withdraw join requests.');
    const row = await this.store.transaction(async store => {
      await store.lockChannel(channelId);
      const previous = await store.getJoinRequest(channelId, actor.id);
      if (!previous || previous.requestId !== requestId) throw new ChannelNotFoundError('Join request not found.');
      if (previous.status === 'withdrawn') return previous;
      if (previous.status !== 'pending') throw new Error('This join request is no longer pending.');
      const next = { ...previous, status: 'withdrawn' as const };
      await store.upsertJoinRequest(next);
      return next;
    });
    return this.joinRequestView(row);
  }

  async decideJoinRequest(actor: MemberRef, channelId: string, requestId: string, decision: 'approve' | 'reject') {
    await this.requireCreatorIn(this.store, channelId, actor);
    const candidate = await this.store.getJoinRequestById(channelId, requestId);
    if (!candidate) throw new ChannelNotFoundError('Join request not found.');
    if (decision === 'approve' && candidate.status === 'pending') await this.activeApplicant(candidate.clientId);
    const result = await this.store.transaction(async store => {
      await store.lockChannel(channelId);
      await this.requireCreatorIn(store, channelId, actor);
      const previous = await store.getJoinRequest(channelId, candidate.clientId);
      if (!previous || previous.requestId !== requestId) throw new ChannelNotFoundError('Join request not found.');
      const status = decision === 'approve' ? 'approved' : 'rejected';
      if (previous.status === status) return { row: previous, joined: false };
      if (previous.status !== 'pending') throw new Error('This join request is no longer pending.');
      const row: ChannelJoinRequestRow = { ...previous, status };
      await store.upsertJoinRequest(row);
      const joined = status === 'approved' && !(await store.listMembers(channelId))
        .some(member => member.kind === 'human' && member.id === row.clientId && !member.leftAt);
      if (joined) await store.upsertMember({ kind: 'human', id: row.clientId, channelId, joinedAt: new Date().toISOString() });
      return { row, joined };
    });
    if (result.joined) this.publish({ type: 'channel.member.joined', payload: {
      channelId, member: { kind: 'human', id: result.row.clientId }, actor,
    } });
    return this.joinRequestView(result.row);
  }

  async addMember(actor: MemberRef, channelId: string, value: unknown, access: ChannelManageAccess = {}): Promise<ChannelMember> {
    const member = memberRefSchema.parse(value);
    await this.requireJoinable(member, identifier.parse(channelId));
    const result = await this.store.transaction(async (store) => {
      await store.lockChannel(identifier.parse(channelId));
      // Ordinary members cannot use direct add to bypass the creator. Keep Studio
      // authority's explicit administrative recovery, outside join decisions.
      const channel = member.kind === 'human' && !access.studio
        ? await this.requireCreatorIn(store, channelId, actor)
        : await this.requireManagerIn(store, channelId, actor, access);
      if (member.kind === 'pet') {
        // Pets are a projection, never raw membership rows. Revalidate after
        // awaited access/locking rather than admitting a Pet that closed meanwhile.
        const pet = this.requirePet(member.id, channel.channelId);
        return { row: { channelId: channel.channelId, ...member, joinedAt: pet.createdAt }, joined: false };
      }
      const existing = (await this.memberRows(store, channel.channelId)).find(item => item.kind === member.kind && item.id === member.id);
      if (existing && !existing.leftAt) return { row: existing, joined: false };
      if ((await store.getJoinRequest(channel.channelId, member.id))?.status === 'pending') {
        throw new Error('Decide the pending join request instead.');
      }
      const row = { channelId: channel.channelId, ...member, joinedAt: new Date().toISOString() };
      await store.upsertMember(row);
      return { row, joined: true };
    });
    if (result.joined) this.publish({ type: 'channel.member.joined', payload: { channelId: result.row.channelId, member, actor } });
    return this.memberView(result.row, await this.humanLabels([result.row]));
  }

  async dissolveChannel(actor: MemberRef, channelId: string, retirePets: (id: string) => Promise<void>): Promise<void> {
    const id = identifier.parse(channelId);
    const requireCreator = async (store: ChannelStore) => {
      const channel = await this.requireChannel(store, id, true);
      if (!isChannelCreator(channel, actor)) {
        throw new ChannelAccessError('Only the Channel creator can dissolve this Channel.');
      }
    };
    await requireCreator(this.store);
    if (this.isDissolving(id)) throw new Error('This Channel is already being dissolved.');
    this.dissolving.add(id);
    try {
      // Pet lifecycle uses the same database; never wait for it in a Channel transaction.
      await retirePets(id);
      await this.store.transaction(async store => {
        await store.lockChannel(id);
        await requireCreator(store);
        await store.deleteChannel(id);
      });
    } finally {
      this.dissolving.delete(id);
    }
    this.publish({ type: 'channel.dissolved', payload: { channelId: id } });
  }

  async removeMember(actor: MemberRef, channelId: string, value: unknown, access: ChannelManageAccess = {}): Promise<void> {
    const member = memberRefSchema.parse(value);
    if (member.kind === 'pet') {
      const channel = await this.requireManagerIn(this.store, channelId, actor, access);
      const pet = this.pets().find(pet => pet.petId === member.id && pet.channelId === channel.channelId);
      const owner = pet?.channelId ?? await this.petOwner?.(member.id);
      if (owner !== channel.channelId) return;
      await this.removePet(member.id, { confirmStop: access.confirmStop });
      this.publish({ type: 'channel.member.left', payload: { channelId: channel.channelId, member, actor } });
      return;
    }
    const left = await this.store.transaction(async (store) => {
      // Two removals counting the same humans must not both pass the last-human check.
      await store.lockChannel(identifier.parse(channelId));
      const channel = await this.requireManagerIn(store, channelId, actor, access);
      const current = (await this.memberRows(store, channel.channelId)).filter(item => !item.leftAt);
      const existing = current.find(item => item.kind === member.kind && item.id === member.id);
      if (!existing) return null;
      if (existing.kind === 'human' && current.filter(item => item.kind === 'human').length === 1) {
        throw new ChannelLastHumanError(`human:${existing.id} is the last human member of Channel "${channel.channelId}" and cannot be removed.`);
      }
      if (existing.id === channel.createdBy.id && (await store.listJoinRequests({ channelId })).length) {
        throw new Error('Resolve pending join requests before removing the Channel creator.');
      }
      await store.upsertMember({ ...existing, leftAt: new Date().toISOString() });
      return channel.channelId;
    });
    if (left) this.publish({ type: 'channel.member.left', payload: { channelId: left, member, actor } });
  }

  /**
   * Save one member's message. Mentions are resolved against current members.
   * A human's unknown mention rejects the message; a Pet's reply has no one to
   * reject it to, so it is kept without mentions and `mentionError` says why.
   * With an externalRef already saved for this author, the earlier message
   * is returned and `created` is false.
   */
  async postMessage(author: MemberRef, channelId: string, input: unknown, options: {
    externalRef?: string; headReplyTo?: string; headReviewInterruptId?: string; signal?: AbortSignal;
    preventPetMentions?: boolean; authority?: ChannelMessageRow['authority'];
  } = {}): Promise<{
    message: ChannelMessage; created: boolean; mentionError?: string;
  }> {
    const trustedAuthor = memberRefSchema.parse(author);
    const completed = trustedAuthor.kind === 'pet' && !!options.externalRef;
    const value = (completed ? completedMessageSchema : channelMessageSchema).parse(input);
    const summary = completed ? initialReplySummary(value.body) : undefined;
    // Head deduplication is not resident completion authority. A fresh Head
    // write must still be an active member and reference its actual trigger.
    if (options.headReplyTo !== undefined && (options.externalRef !== undefined || trustedAuthor.kind !== 'pet'
      || !options.headReplyTo || value.replyTo !== options.headReplyTo)) {
      throw new Error('Invalid Head reply reference.');
    }
    if (options.headReviewInterruptId !== undefined && !options.headReplyTo) {
      throw new Error('A Head review reminder must reference its source.');
    }
    const { authority } = options;
    if ((authority?.kind === 'studio' && trustedAuthor.kind !== 'human')
      || (authority?.kind === 'review' && (!options.headReviewInterruptId || options.headReviewInterruptId !== authority.interruptId))) {
      throw new Error('Invalid Channel message authority.');
    }
    const dedupeRef = options.headReplyTo !== undefined
      ? `head-reply:${options.headReplyTo}${options.headReviewInterruptId ? `:review:${options.headReviewInterruptId}` : ''}`
      : options.externalRef;
    // Only the internal resident-reply path supplies an external reference.
    // Its final event may be handled after close settled; ownership and the
    // Plugin's exact persisted session binding remain valid history authority.
    const retainedPetReply = trustedAuthor.kind === 'pet' && !!options.externalRef
      && await this.petOwner?.(trustedAuthor.id) === identifier.parse(channelId);
    // Mentions record labels; read them first (a member who joins meanwhile is labelled by id).
    const labels = await this.humanLabels(await this.store.listMembers(identifier.parse(channelId)));
    let mentionError: string | undefined;
    const result = await this.store.transaction(async (store) => {
      const channel = retainedPetReply ? await this.requireChannel(store, channelId)
        : await this.requireMemberIn(store, channelId, trustedAuthor);
      if (value.replyTo && !(await store.getMessage(channel.channelId, value.replyTo))) {
        throw new Error('Message reference does not exist in this Channel.');
      }
      let mentions: ChannelMention[];
      try { mentions = parseChannelMentions(value.body, value.mentions, await this.membersIn(store, channel.channelId, labels)); }
      catch (error) {
        if (trustedAuthor.kind !== 'pet' || options.preventPetMentions) throw error;
        mentionError = error instanceof Error ? error.message : String(error);
        mentions = [];
      }
      if (options.preventPetMentions && mentions.some(mention => mention.participantId.startsWith('pet:'))) {
        throw new Error('This reply cannot mention a Pet.');
      }
      // A Head may be stopped while membership or context lookups are pending.
      // Do not begin its write after cancellation.
      options.signal?.throwIfAborted();
      const messageId = randomUUID();
      const message = await store.appendMessage({
        messageId, channelId: channel.channelId, author: trustedAuthor, occurredAt: new Date().toISOString(),
        ...(dedupeRef ? { externalRef: dedupeRef } : {}),
        ...(authority ? { authority } : {}),
        ...(summary ? { summary } : {}),
        body: value.body, ...(value.replyTo ? { replyTo: value.replyTo } : {}), mentions,
        ...(value.deliverables !== undefined ? { deliverables: value.deliverables } : {}),
      });
      return { message: publicMessage(message), created: message.messageId === messageId };
    });
    if (result.created) this.publish({ type: 'channel.message.created', payload: result.message });
    return { ...result, ...(result.created && mentionError ? { mentionError } : {}) };
  }

  /** Presentation only. Never publish these invalidations as Channel or Studio events. */
  subscribeSummary(listener: (channelId: string, messageId: string) => void): () => void {
    this.summaryListeners.add(listener);
    return () => this.summaryListeners.delete(listener);
  }

  async saveSummary(message: ChannelMessage, summary: string, signal: AbortSignal): Promise<void> {
    if (signal.aborted || message.author.kind !== 'pet' || !message.externalRef || message.replyTo
      || !message.summary || summary === message.summary || !validReplySummary(summary, message.body)) return;
    const { channelId, messageId } = message;
    const updated = await this.store.transaction(async store => {
      const check = () => {
        signal.throwIfAborted();
        this.requirePet(message.author.id, channelId);
        if (this.isDissolving(channelId)) throw new Error('Channel unavailable.');
      };
      check();
      const changed = await store.updateSummary(message, summary);
      check(); // Roll back if the Head detached while the write was pending.
      return changed;
    });
    if (!updated) return;
    for (const listener of [...this.summaryListeners]) {
      try { void Promise.resolve(listener(channelId, messageId)).catch(() => {}); }
      catch { /* A failed display refresh cannot undo the committed preview. */ }
    }
  }

  async getMessage(channelId: string, messageId: string): Promise<ChannelMessage | undefined> {
    const message = await this.store.getMessage(channelId, messageId);
    return message && publicMessage(message);
  }

  /** The (Channel, Pet) session, reserved on first use. */
  reserveSession(channelId: string, petId: string, allocate: () => string): Promise<ChannelSessionBinding> {
    return this.store.transaction(async (store) => {
      const channel = await this.requireMemberIn(store, channelId, { kind: 'pet', id: petId });
      return await store.getSession(channel.channelId, petId)
        ?? await store.reserveSession({ channelId: channel.channelId, petId, sessionId: identifier.parse(allocate()), registered: false });
    });
  }
  async confirmSession(binding: ChannelSessionBinding): Promise<ChannelSessionBinding> {
    if (!binding.registered) await this.store.confirmSession(binding);
    return { ...binding, registered: true };
  }
  getSession(channelId: string, petId: string): Promise<ChannelSessionBinding | undefined> {
    return this.store.getSession(channelId, petId);
  }
  async listSessions(actor: MemberRef, channelId: string): Promise<ChannelSessionBinding[]> {
    return this.store.listSessions((await this.requireMember(channelId, actor)).channelId);
  }
}
