import type { Kysely, Selectable } from 'kysely';
import { parseDeliverables } from '@pinpawo/agent-contracts';
import type {
  ChannelJoinRequestRow, ChannelMemberRow, ChannelMessageRow, ChannelRow, ChannelSessionRow, ChannelStore, MemberRef, MessagePage, MessageRange, Page, PageOf,
} from '../channelStore';
import type { ChannelDatabase } from './schema';

type Record<T extends keyof ChannelDatabase> = Selectable<ChannelDatabase[T]>;

function channelRow(record: Record<'channels'>): ChannelRow {
  return {
    channelId: record.channel_id, title: record.title,
    ...(record.description === null ? {} : { description: record.description }),
    ...(record.prompt === null ? {} : { prompt: record.prompt }),
    ...(record.workdir === null ? {} : { workdir: record.workdir }),
    createdBy: { kind: record.created_by_kind, id: record.created_by_id },
    createdAt: record.created_at, updatedAt: record.updated_at,
  };
}
function memberRow(record: Record<'channel_members'>): ChannelMemberRow {
  return {
    channelId: record.channel_id, kind: record.member_kind, id: record.member_id, joinedAt: record.joined_at,
    ...(record.left_at === null ? {} : { leftAt: record.left_at }),
  };
}
function joinRequestRow(row: Record<'channel_join_requests'>): ChannelJoinRequestRow {
  return { requestId: row.request_id, channelId: row.channel_id, clientId: row.client_id, status: row.status };
}
function messageData({ body, replyTo, mentions, deliverables, authority, summary }: Omit<ChannelMessageRow, 'sequence'>) {
  return JSON.stringify({ body, replyTo, mentions, authority, deliverables, summary });
}
function messageRow(record: Record<'channel_messages'>): ChannelMessageRow {
  const data = JSON.parse(record.data) as Pick<ChannelMessageRow, 'body' | 'replyTo' | 'mentions' | 'deliverables' | 'authority' | 'summary'>;
  return {
    sequence: record.sequence, messageId: record.message_id, channelId: record.channel_id,
    author: { kind: record.author_kind, id: record.author_id }, occurredAt: record.occurred_at,
    ...(record.external_ref === null ? {} : { externalRef: record.external_ref }),
    ...(data.summary ? { summary: data.summary } : {}),
    body: data.body, ...(data.replyTo ? { replyTo: data.replyTo } : {}), mentions: data.mentions,
    ...(data.deliverables !== undefined ? { deliverables: parseDeliverables(data.deliverables) } : {}),
    ...(data.authority ? { authority: data.authority } : {}),
  };
}
function sessionRow(record: Record<'channel_sessions'>): ChannelSessionRow {
  return { channelId: record.channel_id, petId: record.pet_id, sessionId: record.session_id, registered: !!record.registered };
}
function paged<T, R>(records: T[], { after, limit }: Page, cursor: (record: T) => number, row: (record: T) => R): PageOf<R> {
  const items = records.slice(0, limit);
  return { items: items.map(row), nextAfter: items.length ? cursor(items.at(-1)!) : after, hasMore: records.length > limit };
}

/** The ChannelStore on the Studio database (SQLite or Postgres). */
export class KyselyChannelStore implements ChannelStore {
  constructor(private readonly db: Kysely<ChannelDatabase>) {}

  transaction<T>(work: (store: ChannelStore) => Promise<T>): Promise<T> {
    if (this.db.isTransaction) return work(this);
    return this.db.transaction().execute(trx => work(new KyselyChannelStore(trx)));
  }

  async createChannel(row: ChannelRow): Promise<void> {
    await this.db.insertInto('channels').values({
      channel_id: row.channelId, title: row.title, description: row.description ?? null, prompt: row.prompt ?? null,
      workdir: row.workdir ?? null,
      created_by_kind: row.createdBy.kind, created_by_id: row.createdBy.id, created_at: row.createdAt, updated_at: row.updatedAt,
    }).execute();
  }

  async deleteChannel(channelId: string): Promise<void> {
    if (!this.db.isTransaction) throw new Error('Channel deletion requires a transaction.');
    for (const table of ['channel_messages', 'channel_members', 'channel_sessions', 'channel_join_requests'] as const) {
      await this.db.deleteFrom(table).where('channel_id', '=', channelId).execute();
    }
    await this.db.deleteFrom('channels').where('channel_id', '=', channelId).execute();
  }

  async updateChannel(channelId: string, patch: { title?: string; description?: string | null; prompt?: string | null; updatedAt: string }): Promise<void> {
    const result = await this.db.updateTable('channels').set({
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
      updated_at: patch.updatedAt,
    }).where('channel_id', '=', channelId).executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) throw new Error(`Unknown Channel "${channelId}".`);
  }

  async getChannel(channelId: string): Promise<ChannelRow | undefined> {
    const record = await this.db.selectFrom('channels').selectAll().where('channel_id', '=', channelId).executeTakeFirst();
    return record ? channelRow(record) : undefined;
  }

  async lockChannel(channelId: string): Promise<boolean> {
    // A no-op write takes the row lock on Postgres; SQLite has one writer anyway.
    const result = await this.db.updateTable('channels').set(eb => ({ updated_at: eb.ref('updated_at') }))
      .where('channel_id', '=', channelId).executeTakeFirst();
    return Number(result.numUpdatedRows) === 1;
  }

  async listChannels(filter: { member?: MemberRef; channelId?: string }, page: Page): Promise<PageOf<ChannelRow>> {
    let query = this.db.selectFrom('channels').selectAll('channels')
      .where('channels.seq', '>', page.after).orderBy('channels.seq').limit(page.limit + 1);
    if (filter.channelId !== undefined) query = query.where('channels.channel_id', '=', filter.channelId);
    if (filter.member) {
      const { kind, id } = filter.member;
      query = query.innerJoin('channel_members', 'channel_members.channel_id', 'channels.channel_id')
        .where('channel_members.member_kind', '=', kind).where('channel_members.member_id', '=', id)
        .where('channel_members.left_at', 'is', null);
    }
    return paged(await query.execute(), page, record => record.seq, channelRow);
  }

  async listMembers(channelId: string): Promise<ChannelMemberRow[]> {
    const records = await this.db.selectFrom('channel_members').selectAll().where('channel_id', '=', channelId)
      .orderBy('joined_at').orderBy('member_kind').orderBy('member_id').execute();
    return records.map(memberRow);
  }

  async upsertMember(row: ChannelMemberRow): Promise<void> {
    await this.db.insertInto('channel_members').values({
      channel_id: row.channelId, member_kind: row.kind, member_id: row.id, joined_at: row.joinedAt, left_at: row.leftAt ?? null,
    }).onConflict(conflict => conflict.columns(['channel_id', 'member_kind', 'member_id']).doUpdateSet({
      joined_at: eb => eb.ref('excluded.joined_at'), left_at: eb => eb.ref('excluded.left_at'),
    })).execute();
  }

  async listJoinRequests(filter: { channelId: string } | { clientId: string }): Promise<ChannelJoinRequestRow[]> {
    const query = this.db.selectFrom('channel_join_requests').selectAll();
    const rows = await ('channelId' in filter
      ? query.where('channel_id', '=', filter.channelId).where('status', '=', 'pending')
      : query.where('client_id', '=', filter.clientId)).orderBy('channel_id').orderBy('client_id').execute();
    return rows.map(joinRequestRow);
  }

  async getJoinRequest(channelId: string, clientId: string): Promise<ChannelJoinRequestRow | undefined> {
    const row = await this.db.selectFrom('channel_join_requests').selectAll()
      .where('channel_id', '=', channelId).where('client_id', '=', clientId).executeTakeFirst();
    return row && joinRequestRow(row);
  }

  async getJoinRequestById(channelId: string, requestId: string): Promise<ChannelJoinRequestRow | undefined> {
    const row = await this.db.selectFrom('channel_join_requests').selectAll()
      .where('channel_id', '=', channelId).where('request_id', '=', requestId).executeTakeFirst();
    return row && joinRequestRow(row);
  }

  async upsertJoinRequest(row: ChannelJoinRequestRow): Promise<void> {
    await this.db.insertInto('channel_join_requests').values({
      request_id: row.requestId, channel_id: row.channelId, client_id: row.clientId, status: row.status,
    }).onConflict(conflict => conflict.columns(['channel_id', 'client_id']).doUpdateSet({
      request_id: row.requestId, status: row.status,
    })).execute();
  }

  async appendMessage(row: Omit<ChannelMessageRow, 'sequence'>): Promise<ChannelMessageRow> {
    const inserted = await this.db.insertInto('channel_messages').values({
      message_id: row.messageId, channel_id: row.channelId, author_kind: row.author.kind, author_id: row.author.id,
      occurred_at: row.occurredAt, external_ref: row.externalRef ?? null,
      data: messageData(row),
    }).onConflict(conflict => conflict.columns(['author_kind', 'author_id', 'external_ref']).doNothing())
      .returning('sequence').executeTakeFirst();
    if (inserted) return { ...row, sequence: inserted.sequence };
    // Only an external_ref the author already recorded can conflict.
    const existing = await this.db.selectFrom('channel_messages').selectAll()
      .where('author_kind', '=', row.author.kind).where('author_id', '=', row.author.id)
      .where('external_ref', '=', row.externalRef!).executeTakeFirstOrThrow();
    return messageRow(existing);
  }

  async updateSummary(expected: ChannelMessageRow, summary: string): Promise<boolean> {
    const result = await this.db.updateTable('channel_messages')
      .set({ data: messageData({ ...expected, summary }) })
      .where('channel_id', '=', expected.channelId).where('message_id', '=', expected.messageId)
      .where('sequence', '=', expected.sequence).where('occurred_at', '=', expected.occurredAt)
      .where('author_kind', '=', expected.author.kind).where('author_id', '=', expected.author.id)
      .where('external_ref', '=', expected.externalRef!).where('data', '=', messageData(expected))
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  async getMessage(channelId: string, messageId: string): Promise<ChannelMessageRow | undefined> {
    const record = await this.db.selectFrom('channel_messages').selectAll()
      .where('channel_id', '=', channelId).where('message_id', '=', messageId).executeTakeFirst();
    return record ? messageRow(record) : undefined;
  }

  async readMessages(channelId: string, range: MessageRange): Promise<MessagePage> {
    const history = this.db.selectFrom('channel_messages').selectAll().where('channel_id', '=', channelId);
    // Read one past the limit in the direction asked; ask once about the other side.
    const beyond = async (op: '<' | '>', sequence: number) => !!await this.db.selectFrom('channel_messages').select('sequence')
      .where('channel_id', '=', channelId).where('sequence', op, sequence).limit(1).executeTakeFirst();
    if ('after' in range) {
      const records = await history.where('sequence', '>', range.after).orderBy('sequence').limit(range.limit + 1).execute();
      const items = records.slice(0, range.limit);
      const nextBefore = items[0]?.sequence ?? range.after + 1;
      return {
        items: items.map(messageRow), nextAfter: items.at(-1)?.sequence ?? range.after, hasMore: records.length > range.limit,
        nextBefore, hasEarlier: await beyond('<', nextBefore),
      };
    }
    const records = await (range.before === undefined ? history : history.where('sequence', '<', range.before))
      .orderBy('sequence', 'desc').limit(range.limit + 1).execute();
    const items = records.slice(0, range.limit).reverse();
    const nextAfter = items.at(-1)?.sequence ?? (range.before ?? 1) - 1;
    return {
      items: items.map(messageRow), nextAfter, hasMore: await beyond('>', nextAfter),
      nextBefore: items[0]?.sequence ?? range.before ?? 1, hasEarlier: records.length > range.limit,
    };
  }

  async getSession(channelId: string, petId: string): Promise<ChannelSessionRow | undefined> {
    const record = await this.db.selectFrom('channel_sessions').selectAll()
      .where('channel_id', '=', channelId).where('pet_id', '=', petId).executeTakeFirst();
    return record ? sessionRow(record) : undefined;
  }

  async reserveSession(row: ChannelSessionRow): Promise<ChannelSessionRow> {
    await this.db.insertInto('channel_sessions').values({
      channel_id: row.channelId, pet_id: row.petId, session_id: row.sessionId, registered: row.registered ? 1 : 0,
    }).onConflict(conflict => conflict.columns(['channel_id', 'pet_id']).doNothing()).execute();
    return (await this.getSession(row.channelId, row.petId))!;
  }

  async confirmSession(row: ChannelSessionRow): Promise<void> {
    const result = await this.db.updateTable('channel_sessions').set({ registered: 1 })
      .where('channel_id', '=', row.channelId).where('pet_id', '=', row.petId).where('session_id', '=', row.sessionId)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) throw new Error('Channel session binding changed.');
  }

  async listSessions(channelId: string): Promise<ChannelSessionRow[]> {
    const records = await this.db.selectFrom('channel_sessions').selectAll().where('channel_id', '=', channelId).orderBy('pet_id').execute();
    return records.map(sessionRow);
  }
}
