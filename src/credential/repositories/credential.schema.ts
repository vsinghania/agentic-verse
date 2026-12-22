import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, timestamp, unique, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import { subjects } from '../../subject/repositories/subject.schema.js';
import { tenants } from '../../tenant/repositories/tenant.schema.js';

export const credentials = pgTable('credentials', {
  id: uuid('id').primaryKey(),
  tenant_id: uuid('tenant_id').notNull().references(() => tenants.id),
  subject_id: uuid('subject_id'),
  binding_key: text('binding_key').notNull(),
  mechanism: text('mechanism', { enum: ['bearer', 'api_key'] }).notNull(),
  header_name: text('header_name', { enum: ['x-api-key', 'api-key'] }),
  allowed_origin: text('allowed_origin').notNull(),
  encryption_key_id: text('encryption_key_id').notNull(),
  encrypted_secret: text('encrypted_secret').notNull(),
  expires_at: timestamp('expires_at', { withTimezone: true }),
  revoked_at: timestamp('revoked_at', { withTimezone: true }),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({
    name: 'credentials_subject_tenant_fk',
    columns: [table.tenant_id, table.subject_id],
    foreignColumns: [subjects.tenant_id, subjects.id],
  }),
  unique('credentials_tenant_identity').on(table.tenant_id, table.id),
  uniqueIndex('credentials_tenant_binding').on(table.tenant_id, table.binding_key)
    .where(sql`${table.subject_id} IS NULL`),
  uniqueIndex('credentials_subject_binding').on(table.tenant_id, table.subject_id, table.binding_key)
    .where(sql`${table.subject_id} IS NOT NULL`),
  index('credentials_list').on(table.tenant_id, table.id),
  check('credentials_mechanism_valid', sql`(
    (${table.mechanism} = 'bearer' AND ${table.header_name} IS NULL) OR
    (${table.mechanism} = 'api_key' AND ${table.header_name} IS NOT NULL
      AND ${table.header_name} IN ('x-api-key', 'api-key'))
  )`),
  check('credentials_binding_valid', sql`${table.binding_key} ~ '^[A-Za-z0-9_.-]{1,100}$'`),
]);
