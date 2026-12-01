import { sql, type Kysely } from 'kysely';
import type { StudioMigrations } from '../../../storage/studioStorage';

/** Studio client identities. */
export const clientMigrations: StudioMigrations = {
  '0001_clients': {
    async up(db: Kysely<unknown>) {
      await db.schema.createTable('studio_clients')
        .addColumn('client_id', 'text', column => column.primaryKey())
        .addColumn('label', 'text', column => column.notNull())
        .addColumn('created_at', 'text', column => column.notNull())
        .addColumn('revoked_at', 'text')
        .execute();
      await db.schema.createTable('studio_client_keys')
        .addColumn('key_hash', 'text', column => column.primaryKey())
        .addColumn('client_id', 'text', column => column.notNull().references('studio_clients.client_id'))
        .addColumn('created_at', 'text', column => column.notNull())
        .addColumn('revoked_at', 'text')
        .execute();
      await db.schema.createIndex('studio_client_keys_by_client').on('studio_client_keys').column('client_id').execute();
    },
  },
  '0006_client_display_name': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('studio_clients').addColumn('display_name', 'text').execute();
      // Preserve existing names without reclassifying values such as "Local".
      await sql`update studio_clients set display_name = label`.execute(db);
      await db.schema.alterTable('studio_clients').dropColumn('label').execute();
    },
  },
  '0007_client_avatar': {
    async up(db: Kysely<unknown>) {
      await db.schema.alterTable('studio_clients').addColumn('avatar_data_url', 'text').execute();
    },
  },
};
