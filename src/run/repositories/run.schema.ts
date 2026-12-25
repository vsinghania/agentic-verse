import { sql } from 'drizzle-orm';
import {
  bigint, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uuid,
} from 'drizzle-orm/pg-core';
import type { PgTableExtraConfigValue } from 'drizzle-orm/pg-core';

import { sessions } from '../../session/repositories/session.schema.js';
import { subjects } from '../../subject/repositories/subject.schema.js';
import { tenants } from '../../tenant/repositories/tenant.schema.js';
import type { SubmissionPolicy } from '../run.types.js';
import { ATTEMPT_STATUSES, RUN_SOURCES, RUN_STATUSES, TASK_TERMINAL_STATUSES } from '../run.types.js';

export const runs = pgTable('runs', {
  id: uuid('id').default(sql`uuidv7()`).primaryKey(),
  tenant_id: uuid('tenant_id').notNull().references(() => tenants.id),
  subject_id: uuid('subject_id'),
  source: text('source', { enum: RUN_SOURCES }).notNull(),
  status: text('status', { enum: RUN_STATUSES }).notNull().default('QUEUED'),
  session_id: uuid('session_id'),
  session_sequence: bigint('session_sequence', { mode: 'bigint' }),
  runtime_context: jsonb('runtime_context'),
  pinned_graph: jsonb('pinned_graph'),
  entry_node_id: text('entry_node_id'),
  final_node_id: text('final_node_id'),
  input: jsonb('input').notNull(),
  output: jsonb('output'),
  active_attempt_id: uuid('active_attempt_id'),
  el_capitan_task_id: text('el_capitan_task_id'),
  el_capitan_terminal_status: text('el_capitan_terminal_status', { enum: TASK_TERMINAL_STATUSES }),
  el_capitan_workflow_run_id: text('el_capitan_workflow_run_id'),
  idempotency_key: text('idempotency_key'),
  request_hash: text('request_hash'),
  next_event_sequence: bigint('next_event_sequence', { mode: 'bigint' }).notNull().default(sql`1`),
  error: jsonb('error'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  started_at: timestamp('started_at', { withTimezone: true }),
  completed_at: timestamp('completed_at', { withTimezone: true }),
}, (table): PgTableExtraConfigValue[] => [
  unique('runs_tenant_identity').on(table.tenant_id, table.id),
  unique('runs_session_identity').on(table.tenant_id, table.session_id, table.id),
  unique('runs_session_sequence').on(table.tenant_id, table.session_id, table.session_sequence),
  foreignKey({
    name: 'runs_owned_session',
    columns: [table.tenant_id, table.session_id],
    foreignColumns: [sessions.tenant_id, sessions.id],
  }),
  check('runs_graph_owner', sql`
    (${table.session_id} IS NULL AND ${table.session_sequence} IS NULL
      AND ${table.pinned_graph} IS NOT NULL AND ${table.entry_node_id} IS NOT NULL)
    OR (${table.session_id} IS NOT NULL AND ${table.session_sequence} IS NOT NULL AND ${table.session_sequence} > 0
      AND ${table.pinned_graph} IS NULL AND (${table.entry_node_id} IS NOT NULL OR ${table.status} IN ('QUEUED','FAILED')))
  `),
  check('runs_context_shape', sql`
    (${table.session_id} IS NOT NULL AND ${table.status} = 'SUCCEEDED') = (${table.runtime_context} IS NOT NULL)
    AND (${table.runtime_context} IS NULL OR jsonb_typeof(${table.runtime_context}) = 'object')
  `),
  index('runs_session_queue').on(table.tenant_id, table.session_id, table.session_sequence)
    .where(sql`${table.session_id} IS NOT NULL AND ${table.status} = 'QUEUED' AND ${table.entry_node_id} IS NULL`),
  unique('runs_tenant_key').on(table.tenant_id, table.idempotency_key),
  unique('runs_tenant_task').on(table.tenant_id, table.el_capitan_task_id),
  foreignKey({
    name: 'runs_owned_subject',
    columns: [table.tenant_id, table.subject_id],
    foreignColumns: [subjects.tenant_id, subjects.id],
  }),
  foreignKey({
    name: 'runs_owned_active_attempt',
    columns: [table.tenant_id, table.id, table.active_attempt_id],
    foreignColumns: [run_attempts.tenant_id, run_attempts.run_id, run_attempts.id],
  }),
  check('runs_source_valid', sql`
    (${table.source} = 'api' AND ${table.idempotency_key} IS NOT NULL AND ${table.request_hash} IS NOT NULL
      AND ${table.el_capitan_workflow_run_id} IS NULL)
    OR (${table.source} = 'el_capitan' AND ${table.idempotency_key} IS NULL AND ${table.request_hash} IS NULL
      AND ${table.el_capitan_task_id} IS NOT NULL)
  `),
  check('runs_status_valid', sql`${table.status} IN ('QUEUED','RUNNING','RETRYING','SUCCEEDED','FAILED')`),
  check('runs_terminal_shape', sql`
    (${table.status} IN ('SUCCEEDED','FAILED')) = (${table.completed_at} IS NOT NULL)
    AND (${table.status} = 'SUCCEEDED') = (${table.final_node_id} IS NOT NULL AND ${table.output} IS NOT NULL)
    AND (${table.status} = 'FAILED') = (${table.error} IS NOT NULL)
  `),
  check('runs_event_sequence_positive', sql`${table.next_event_sequence} > 0`),
  check('runs_engine_terminal_status_valid', sql`
    ${table.el_capitan_terminal_status} IS NULL OR
    (${table.el_capitan_task_id} IS NOT NULL AND ${table.el_capitan_terminal_status} IN ('succeeded','failed','skipped'))
  `),
  index('runs_unconfirmed_bound_scan').on(table.id).where(sql`
    ${table.el_capitan_task_id} IS NOT NULL AND ${table.el_capitan_terminal_status} IS NULL
  `),
]);

export const run_attempts = pgTable('run_attempts', {
  id: uuid('id').default(sql`uuidv7()`).primaryKey(),
  tenant_id: uuid('tenant_id').notNull(),
  run_id: uuid('run_id').notNull(),
  attempt_number: integer('attempt_number').notNull(),
  el_capitan_attempt_id: text('el_capitan_attempt_id').notNull(),
  fencing_token: bigint('fencing_token', { mode: 'bigint' }).notNull(),
  worker_id: text('worker_id').notNull(),
  status: text('status', { enum: ATTEMPT_STATUSES }).notNull().default('RUNNING'),
  usage: jsonb('usage'),
  error: jsonb('error'),
  next_raw_event_sequence: bigint('next_raw_event_sequence', { mode: 'bigint' }).notNull().default(sql`1`),
  started_at: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completed_at: timestamp('completed_at', { withTimezone: true }),
}, (table): PgTableExtraConfigValue[] => [
  foreignKey({
    name: 'attempts_owned_run',
    columns: [table.tenant_id, table.run_id],
    foreignColumns: [runs.tenant_id, runs.id],
  }),
  unique('attempts_run_identity').on(table.tenant_id, table.run_id, table.id),
  unique('attempts_tenant_identity').on(table.tenant_id, table.id),
  unique('attempts_run_ordinal').on(table.tenant_id, table.run_id, table.attempt_number),
  unique('attempts_tenant_engine_attempt').on(table.tenant_id, table.el_capitan_attempt_id),
  check('attempts_identity_positive', sql`${table.attempt_number} > 0 AND ${table.fencing_token} > 0
    AND ${table.next_raw_event_sequence} > 0`),
  check('attempts_status_valid', sql`${table.status} IN ('RUNNING','SUCCEEDED','FAILED','ABANDONED')`),
  check('attempts_terminal_shape', sql`(${table.status} = 'RUNNING') = (${table.completed_at} IS NULL)
    AND (${table.status} = 'FAILED') = (${table.error} IS NOT NULL)`),
]);

export const dispatch_outbox = pgTable('dispatch_outbox', {
  id: uuid('id').default(sql`uuidv7()`).primaryKey(),
  tenant_id: uuid('tenant_id').notNull(),
  run_id: uuid('run_id').notNull(),
  status: text('status', { enum: ['PENDING', 'DISPATCHED'] }).notNull().default('PENDING'),
  policy: jsonb('policy').$type<SubmissionPolicy>().notNull().default({
    max_attempts: 3,
    max_suspensions: 0,
    attempt_timeout_ms: 30_000,
    retry_base_ms: 250,
    retry_cap_ms: 2000,
  }),
  attempt_count: integer('attempt_count').notNull().default(0),
  next_attempt_at: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
  reservation_id: uuid('reservation_id'),
  reserved_until: timestamp('reserved_until', { withTimezone: true }),
  last_error: text('last_error'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  foreignKey({
    name: 'dispatch_owned_run',
    columns: [table.tenant_id, table.run_id],
    foreignColumns: [runs.tenant_id, runs.id],
  }),
  unique('dispatch_one_per_run').on(table.tenant_id, table.run_id),
  index('dispatch_due').on(table.tenant_id, table.next_attempt_at, table.id)
    .where(sql`${table.status} = 'PENDING'`),
  check('dispatch_status_valid', sql`${table.status} IN ('PENDING','DISPATCHED')`),
  check('dispatch_reservation_shape', sql`
    (${table.reservation_id} IS NULL) = (${table.reserved_until} IS NULL)
    AND (${table.status} = 'PENDING' OR ${table.reservation_id} IS NULL)
    AND ${table.attempt_count} >= 0
  `),
]);

export const run_events = pgTable('run_events', {
  tenant_id: uuid('tenant_id').notNull(),
  run_id: uuid('run_id').notNull(),
  attempt_id: uuid('attempt_id'),
  sequence: bigint('sequence', { mode: 'bigint' }).notNull(),
  event_type: text('event_type').notNull(),
  payload: jsonb('payload').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: 'run_events_sequence', columns: [table.tenant_id, table.run_id, table.sequence] }),
  foreignKey({
    name: 'run_events_owned_run',
    columns: [table.tenant_id, table.run_id],
    foreignColumns: [runs.tenant_id, runs.id],
  }),
  foreignKey({
    name: 'run_events_owned_attempt',
    columns: [table.tenant_id, table.run_id, table.attempt_id],
    foreignColumns: [run_attempts.tenant_id, run_attempts.run_id, run_attempts.id],
  }),
  check('run_events_bounds', sql`${table.sequence} > 0 AND octet_length(${table.payload}::text) <= 8192`),
]);

export const raw_run_events = pgTable('raw_run_events', {
  tenant_id: uuid('tenant_id').notNull(),
  attempt_id: uuid('attempt_id').notNull(),
  sequence: bigint('sequence', { mode: 'bigint' }).notNull(),
  runtime: text('runtime', { enum: ['openai_agents', 'codex'] }).notNull(),
  event_type: text('event_type').notNull(),
  payload: jsonb('payload').notNull(),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ name: 'raw_run_events_sequence', columns: [table.tenant_id, table.attempt_id, table.sequence] }),
  foreignKey({
    name: 'raw_run_events_owned_attempt',
    columns: [table.tenant_id, table.attempt_id],
    foreignColumns: [run_attempts.tenant_id, run_attempts.id],
  }),
  check('raw_run_events_bounds', sql`${table.sequence} > 0 AND octet_length(${table.payload}::text) <= 8192
    AND length(${table.event_type}) BETWEEN 1 AND 80 AND ${table.runtime} IN ('openai_agents','codex')`),
]);
