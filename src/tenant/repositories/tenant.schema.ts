import { sql } from 'drizzle-orm';
import { check, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').primaryKey(),
    name: text('name').notNull(),
    status: text('status', { enum: ['active', 'disabled'] }).notNull().default('active'),
    limits: jsonb('limits').notNull().default({}),
    retention_policy: jsonb('retention_policy').notNull().default({}),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('tenants_name_nonempty', sql`${table.name} ~ '[^[:space:]]'`),
    check('tenants_status_valid', sql`${table.status} IN ('active', 'disabled')`),
    check('tenants_limits_object', sql`jsonb_typeof(${table.limits}) = 'object'`),
    check('tenants_retention_policy_object', sql`jsonb_typeof(${table.retention_policy}) = 'object'`),
  ],
);
