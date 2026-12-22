import type { Kysely, Selectable } from 'kysely';
import type { Schedule, ScheduleEvent, ScheduleFields, ScheduleStatus, ScheduleStore, ScheduleTransition } from '../scheduleStore';
import type { SchedulerDatabase } from './schema';

function scheduleRow(record: Selectable<SchedulerDatabase['schedules']>): Schedule {
  return {
    scheduleId: record.schedule_id,
    petId: record.pet_id,
    channelId: record.channel_id,
    request: record.request,
    runAt: record.run_at,
    status: record.status,
    ...(record.note === null ? {} : { note: record.note }),
    ...(record.status === 'failed' ? { outcomeUnknown: record.outcome_unknown === 1 } : {}),
    ...(record.invocation_id === null ? {} : {
      receipt: { invocationId: record.invocation_id, ...(record.session_id === null ? {} : { sessionId: record.session_id }) },
    }),
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  };
}
function eventRow(record: Selectable<SchedulerDatabase['schedule_events']>): ScheduleEvent {
  return {
    sequence: Number(record.sequence),
    scheduleId: record.schedule_id,
    eventType: record.event_type,
    status: record.status,
    ...(record.note === null ? {} : { note: record.note }),
    occurredAt: record.occurred_at,
  };
}

/** The ScheduleStore on the Studio database (SQLite or Postgres). */
export class KyselyScheduleStore implements ScheduleStore {
  constructor(private readonly db: Kysely<SchedulerDatabase>) {}

  transaction<T>(work: (store: ScheduleStore) => Promise<T>): Promise<T> {
    if (this.db.isTransaction) return work(this);
    return this.db.transaction().execute(trx => work(new KyselyScheduleStore(trx)));
  }

  private insert(schedule: Schedule, key?: string, hash?: string) {
    return this.db.insertInto('schedules').values({
      schedule_id: schedule.scheduleId,
      creation_key: key ?? null,
      creation_hash: hash ?? null,
      pet_id: schedule.petId,
      channel_id: schedule.channelId,
      request: schedule.request,
      run_at: schedule.runAt,
      status: schedule.status,
      note: schedule.note ?? null,
      outcome_unknown: schedule.outcomeUnknown ? 1 : 0,
      invocation_id: schedule.receipt?.invocationId ?? null,
      session_id: schedule.receipt?.sessionId ?? null,
      created_at: schedule.createdAt,
      updated_at: schedule.updatedAt,
    });
  }

  async insertSchedule(schedule: Schedule): Promise<void> {
    await this.insert(schedule).execute();
  }

  async insertScheduleOnce(schedule: Schedule, key: string, hash: string) {
    const inserted = await this.insert(schedule, key, hash)
      .onConflict(conflict => conflict.column('creation_key').doNothing())
      .returning('schedule_id').executeTakeFirst();
    if (inserted) return undefined;
    const existing = await this.db.selectFrom('schedules').selectAll()
      .where('creation_key', '=', key).executeTakeFirstOrThrow();
    return { schedule: scheduleRow(existing), hash: existing.creation_hash! };
  }

  async editSchedule(id: string, expectedUpdatedAt: string, fields: ScheduleFields & { updatedAt: string }) {
    const record = await this.db.updateTable('schedules').set({
      pet_id: fields.petId,
      channel_id: fields.channelId,
      request: fields.request,
      run_at: fields.runAt,
      updated_at: fields.updatedAt,
    }).where('schedule_id', '=', id).where('status', '=', 'scheduled')
      .where('updated_at', '=', expectedUpdatedAt).returningAll().executeTakeFirst();
    return record ? scheduleRow(record) : undefined;
  }

  async getSchedule(scheduleId: string): Promise<Schedule | undefined> {
    const record = await this.db.selectFrom('schedules').selectAll().where('schedule_id', '=', scheduleId).executeTakeFirst();
    return record ? scheduleRow(record) : undefined;
  }

  async listSchedules(filter: { status?: ScheduleStatus; dueBy?: string; limit?: number } = {}): Promise<Schedule[]> {
    let query = this.db.selectFrom('schedules').selectAll();
    if (filter.status !== undefined) query = query.where('status', '=', filter.status);
    if (filter.dueBy !== undefined) query = query.where('run_at', '<=', filter.dueBy);
    query = query.orderBy('run_at').orderBy('created_at').orderBy('schedule_id');
    if (filter.limit !== undefined) query = query.limit(filter.limit);
    return (await query.execute()).map(scheduleRow);
  }

  async transition(scheduleId: string, change: ScheduleTransition): Promise<boolean> {
    let query = this.db.updateTable('schedules').set({
      status: change.status,
      note: change.note ?? null,
      outcome_unknown: change.outcomeUnknown ? 1 : 0,
      updated_at: change.updatedAt,
      ...(change.receipt ? { invocation_id: change.receipt.invocationId, session_id: change.receipt.sessionId ?? null } : {}),
    }).where('schedule_id', '=', scheduleId).where('status', '=', change.from);
    if (change.expectedUpdatedAt !== undefined) query = query.where('updated_at', '=', change.expectedUpdatedAt);
    if (change.dueBy !== undefined) query = query.where('run_at', '<=', change.dueBy);
    const result = await query.executeTakeFirst();
    return Number(result.numUpdatedRows) === 1;
  }

  async appendEvent(event: Omit<ScheduleEvent, 'sequence'>): Promise<ScheduleEvent> {
    const { sequence } = await this.db.insertInto('schedule_events').values({
      schedule_id: event.scheduleId,
      event_type: event.eventType,
      status: event.status,
      note: event.note ?? null,
      occurred_at: event.occurredAt,
    }).returning('sequence').executeTakeFirstOrThrow();
    return { ...event, sequence: Number(sequence) };
  }

  async readEvents(after: number, limit: number): Promise<ScheduleEvent[]> {
    return (await this.db.selectFrom('schedule_events').selectAll()
      .where('sequence', '>', after).orderBy('sequence').limit(limit).execute()).map(eventRow);
  }

  async lastEventSequence(): Promise<number> {
    const { sequence } = await this.db.selectFrom('schedule_events')
      .select(eb => eb.fn.max('sequence').as('sequence')).executeTakeFirstOrThrow();
    return Number(sequence ?? 0);
  }
}
