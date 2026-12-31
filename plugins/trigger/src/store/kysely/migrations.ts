import { sql, type Kysely } from 'kysely';
import type { StudioMigrations, StudioStorageDialect } from '@pinpawo/studio-core';

/** The Trigger schema in Studio storage. */
export function triggerMigrations(dialect: StudioStorageDialect): StudioMigrations {
  const counter = dialect === 'postgres' ? 'serial' : 'integer';
  return {
    '0001_trigger_deliveries': {
      async up(db: Kysely<unknown>) {
        await db.schema.createTable('trigger_deliveries')
          .addColumn('delivery_id', 'text', column => column.primaryKey())
          .addColumn('trigger_id', 'text', column => column.notNull())
          .addColumn('idempotency_key', 'text', column => column.notNull())
          .addColumn('target_pet_id', 'text')
          .addColumn('request', 'text')
          .addColumn('status', 'text', column => column.notNull().check(sql`status in ('dispatching', 'accepted', 'failed')`))
          .addColumn('note', 'text')
          .addColumn('invocation_id', 'text')
          .addColumn('session_id', 'text')
          .addColumn('occurred_at', 'text', column => column.notNull())
          .addColumn('updated_at', 'text', column => column.notNull())
          .addUniqueConstraint('trigger_deliveries_idempotency', ['trigger_id', 'idempotency_key'])
          .execute();
        await db.schema.createIndex('trigger_deliveries_status').on('trigger_deliveries').columns(['status', 'occurred_at']).execute();
        await db.schema.createTable('trigger_delivery_events')
          .addColumn('sequence', counter, column => (dialect === 'postgres' ? column.primaryKey() : column.primaryKey().autoIncrement()))
          .addColumn('delivery_id', 'text', column => column.notNull().references('trigger_deliveries.delivery_id'))
          .addColumn('trigger_id', 'text', column => column.notNull())
          .addColumn('event_type', 'text', column => column.notNull())
          .addColumn('status', 'text', column => column.notNull())
          .addColumn('note', 'text')
          .addColumn('occurred_at', 'text', column => column.notNull())
          .execute();
      },
    },
    '0002_managed_trigger_rules': {
      async up(db: Kysely<unknown>) {
        await db.schema.createTable('trigger_rules')
          .addColumn('trigger_id', 'text', column => column.primaryKey())
          .addColumn('channel_id', 'text', column => column.notNull())
          .addColumn('pet_id', 'text', column => column.notNull())
          .addColumn('source', 'text', column => column.notNull()
            .check(sql`source in ('channel.message.created', 'schedule.fired', 'schedule.failed')`))
          .addColumn('request', 'text', column => column.notNull())
          .addColumn('enabled', 'integer', column => column.notNull().check(sql`enabled in (0, 1)`))
          .addColumn('revision', 'integer', column => column.notNull().check(sql`revision > 0`))
          .execute();
        await db.schema.createIndex('trigger_rules_scope').on('trigger_rules')
          .columns(['channel_id', 'source', 'enabled']).execute();
        // Leave old destinations unknown. Today's rule cannot prove where an earlier delivery went.
        await db.schema.alterTable('trigger_deliveries').addColumn('channel_id', 'text').execute();
        await db.schema.alterTable('trigger_deliveries')
          .addColumn('outcome_unknown', 'integer', column => column.notNull().defaultTo(0))
          .execute();
        await sql`update trigger_deliveries set outcome_unknown = 1
          where status = 'failed' and note = 'dispatch outcome unknown after restart'`.execute(db);
      },
    },
  };
}
