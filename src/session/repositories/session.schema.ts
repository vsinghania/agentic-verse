import { sql } from 'drizzle-orm';
import { bigint, check, foreignKey, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import type { PgTableExtraConfigValue } from 'drizzle-orm/pg-core';

import { runs } from '../../run/repositories/run.schema.js';
import { subjects } from '../../subject/repositories/subject.schema.js';
import { tenants } from '../../tenant/repositories/tenant.schema.js';
import { CONTINUATION_POLICIES } from '../session.types.js';

export const sessions = pgTable('sessions', {
  id: uuid('id').default(sql`uuidv7()`).primaryKey(),
  tenant_id: uuid('tenant_id').notNull().references(() => tenants.id),
  subject_id: uuid('subject_id'),
  pinned_graph: jsonb('pinned_graph').notNull(),
  entry_node_id: text('entry_node_id').notNull(),
  last_active_node_id: text('last_active_node_id'),
  continuation_policy: text('continuation_policy', { enum: CONTINUATION_POLICIES }).notNull().default('entry_agent'),
  status: text('status', { enum: ['OPEN', 'PAUSED'] }).notNull().default('OPEN'),
  active_run_id: uuid('active_run_id'),
  paused_by_run_id: uuid('paused_by_run_id'),
  next_run_sequence: bigint('next_run_sequence', { mode: 'bigint' }).notNull().default(sql`1`),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
  unique('sessions_tenant_identity').on(table.tenant_id, table.id),
  foreignKey({
    name: 'sessions_owned_subject',
    columns: [table.tenant_id, table.subject_id],
    foreignColumns: [subjects.tenant_id, subjects.id],
  }),
  foreignKey({
    name: 'sessions_owned_active_run',
    columns: [table.tenant_id, table.id, table.active_run_id],
    foreignColumns: [runs.tenant_id, runs.session_id, runs.id],
  }),
  foreignKey({
    name: 'sessions_owned_paused_run',
    columns: [table.tenant_id, table.id, table.paused_by_run_id],
    foreignColumns: [runs.tenant_id, runs.session_id, runs.id],
  }),
  check('sessions_sequence_positive', sql`${table.next_run_sequence} > 0`),
  check('sessions_policy_valid', sql`${table.continuation_policy} IN ('entry_agent','last_active')`),
  check('sessions_status_valid', sql`
    (${table.status} = 'OPEN' AND ${table.paused_by_run_id} IS NULL)
    OR (${table.status} = 'PAUSED' AND ${table.active_run_id} IS NULL AND ${table.paused_by_run_id} IS NOT NULL)
  `),
]);
