import { sql, type Kysely } from 'kysely';
import type { StudioMigrations, StudioStorageDialect } from '@pinpawo/studio-core';

/** The Scheduler schema. Data from the earlier scheduler.sqlite is not carried over. */
export function schedulerMigrations(dialect: StudioStorageDialect): StudioMigrations {
  const counter = dialect === 'postgres' ? 'serial' : 'integer';
  const statusCheck = sql`status in ('scheduled', 'dispatching', 'dispatched', 'failed', 'cancelled')`;
  return {
    '0001_schedules': {
      async up(db: Kysely<unknown>) {
        await db.schema.createTable('schedules')
          .addColumn('schedule_id', 'text', column => column.primaryKey())
          .addColumn('pet_id', 'text', column => column.notNull())
          .addColumn('channel_id', 'text', column => column.notNull())
          .addColumn('request', 'text', column => column.notNull())
          .addColumn('run_at', 'text', column => column.notNull())
          .addColumn('status', 'text', column => column.notNull().check(statusCheck))
          .addColumn('note', 'text')
          .addColumn('invocation_id', 'text')
          .addColumn('session_id', 'text')
          .addColumn('created_at', 'text', column => column.notNull())
          .addColumn('updated_at', 'text', column => column.notNull())
          .execute();
        await db.schema.createIndex('schedules_due').on('schedules').columns(['status', 'run_at']).execute();
        await db.schema.createTable('schedule_events')
          .addColumn('sequence', counter, column => (dialect === 'postgres' ? column.primaryKey() : column.primaryKey().autoIncrement()))
          .addColumn('schedule_id', 'text', column => column.notNull().references('schedules.schedule_id'))
          .addColumn('event_type', 'text', column => column.notNull())
          .addColumn('status', 'text', column => column.notNull())
          .addColumn('note', 'text')
          .addColumn('occurred_at', 'text', column => column.notNull())
          .execute();
      },
    },
    '0002_schedule_management': {
      async up(db: Kysely<unknown>) {
        await db.schema.alterTable('schedules').addColumn('creation_key', 'text').execute();
        await db.schema.alterTable('schedules').addColumn('creation_hash', 'text').execute();
        await db.schema.createIndex('schedules_creation_key').unique().on('schedules').column('creation_key').execute();
        await db.schema.alterTable('schedules').addColumn('outcome_unknown', 'integer', column => column.notNull().defaultTo(0)).execute();
        await sql`update schedules set outcome_unknown = 1
          where status = 'failed' and note = 'dispatch outcome unknown after restart'`.execute(db);
      },
    },
  };
}
