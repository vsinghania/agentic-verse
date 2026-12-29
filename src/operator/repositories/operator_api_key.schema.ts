import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const operator_api_keys = pgTable('operator_api_keys', {
  id: uuid('id').primaryKey().default(sql`uuidv7()`),
  label: text('label').notNull(),
  key_digest: text('key_digest').notNull().unique(),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expires_at: timestamp('expires_at', { withTimezone: true }),
  revoked_at: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  check('operator_api_keys_digest_valid', sql`${table.key_digest} ~ '^[0-9a-f]{64}$'`),
  check('operator_api_keys_label_valid', sql`length(btrim(${table.label})) BETWEEN 1 AND 120`),
]);
