import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

import { tenants } from '../../tenant/repositories/tenant.schema.js';

export const subjects = pgTable('subjects', {
  id: uuid('id').default(sql`uuidv7()`).primaryKey(),
  tenant_id: uuid('tenant_id').notNull().references(() => tenants.id),
  external_ref: text('external_ref').notNull(),
  status: text('status', { enum: ['active', 'disabled'] }).notNull().default('active'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('subjects_tenant_external_ref').on(table.tenant_id, table.external_ref),
  unique('subjects_tenant_identity').on(table.tenant_id, table.id),
  check('subjects_external_ref_valid', sql`length(btrim(${table.external_ref})) BETWEEN 1 AND 256`),
  check('subjects_status_valid', sql`${table.status} IN ('active', 'disabled')`),
]);
