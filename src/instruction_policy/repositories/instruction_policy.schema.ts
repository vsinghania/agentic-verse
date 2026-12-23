import { sql } from 'drizzle-orm';
import { boolean, check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { tenants } from '../../tenant/repositories/tenant.schema.js';

export const instruction_policies = pgTable('instruction_policies', {
  id: uuid('id').default(sql`uuidv7()`).primaryKey(),
  tenant_id: uuid('tenant_id').notNull().references(() => tenants.id),
  name: text('name').notNull(),
  instructions: text('instructions').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('instruction_policies_list').on(table.tenant_id, table.id),
  check('instruction_policies_name_valid', sql`length(btrim(${table.name})) BETWEEN 1 AND 120`),
  check('instruction_policies_text_valid', sql`length(btrim(${table.instructions})) BETWEEN 1 AND 16384`),
]);
