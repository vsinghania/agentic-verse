import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import type { PgTableExtraConfigValue } from 'drizzle-orm/pg-core';

import type { JsonValue } from '../../lib/json.types.js';
import { mcp_servers } from '../../mcp_server/repositories/mcp_server.schema.js';
import { tools } from '../../tool/repositories/tool.schema.js';
import { run_attempts } from './run.schema.js';

const identity = {
  id: uuid('id').default(sql`uuidv7()`).primaryKey(),
  tenant_id: uuid('tenant_id').notNull(),
  run_id: uuid('run_id').notNull(),
  attempt_id: uuid('attempt_id').notNull(),
  node_id: text('node_id').notNull(),
  input: jsonb('input').$type<JsonValue>().notNull(),
  output: jsonb('output').$type<JsonValue>(),
  status: text('status', { enum: ['STARTED', 'COMPLETED', 'FAILED', 'UNKNOWN'] }).notNull().default('STARTED'),
  error: text('error'),
  started_at: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completed_at: timestamp('completed_at', { withTimezone: true }),
};

export const agent_invocations = pgTable('agent_invocations', {
  ...identity,
  parent_id: uuid('parent_id'),
  origin_tool_id: uuid('origin_tool_id'),
  agent_id: uuid('agent_id'),
  agent_version_id: uuid('agent_version_id'),
  kind: text('kind', { enum: ['entry', 'delegation'] }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
  unique('agent_invocation_history').on(table.tenant_id, table.run_id, table.id),
  unique('agent_invocation_identity').on(table.tenant_id, table.run_id, table.attempt_id, table.id),
  foreignKey({
    name: 'agent_invocation_attempt',
    columns: [table.tenant_id, table.run_id, table.attempt_id],
    foreignColumns: [run_attempts.tenant_id, run_attempts.run_id, run_attempts.id],
  }),
  foreignKey({
    name: 'agent_invocation_parent',
    columns: [table.tenant_id, table.run_id, table.attempt_id, table.parent_id],
    foreignColumns: [table.tenant_id, table.run_id, table.attempt_id, table.id],
  }),
  foreignKey({
    name: 'agent_invocation_origin',
    columns: [table.tenant_id, table.run_id, table.attempt_id, table.origin_tool_id],
    foreignColumns: [tool_invocations.tenant_id, tool_invocations.run_id, tool_invocations.attempt_id, tool_invocations.id],
  }),
  check('agent_invocation_kind', sql`(${table.kind} = 'entry' AND ${table.parent_id} IS NULL AND ${table.origin_tool_id} IS NULL)
    OR (${table.kind} = 'delegation' AND ${table.parent_id} IS NOT NULL AND ${table.origin_tool_id} IS NOT NULL)`),
  check('agent_invocation_status', sql`${table.status} IN ('STARTED','COMPLETED','FAILED','UNKNOWN')
    AND (${table.status} = 'STARTED') = (${table.completed_at} IS NULL)`),
]);

export const tool_invocations = pgTable('tool_invocations', {
  ...identity,
  parent_id: uuid('parent_id').notNull(),
  tool_id: uuid('tool_id'),
  server_id: uuid('server_id'),
  name: text('name').notNull(),
  call_id: text('call_id'),
  retry_safety: text('retry_safety', { enum: ['read_only', 'idempotent', 'non_idempotent', 'unknown'] }).notNull(),
  operation_id: uuid('operation_id'),
  retry_of: uuid('retry_of'),
  binding_hash: text('binding_hash'),
}, (table): PgTableExtraConfigValue[] => [
  unique('tool_invocation_identity').on(table.tenant_id, table.run_id, table.attempt_id, table.id),
  unique('tool_invocation_operation').on(table.tenant_id, table.run_id, table.id),
  foreignKey({
    name: 'tool_invocation_parent',
    columns: [table.tenant_id, table.run_id, table.attempt_id, table.parent_id],
    foreignColumns: [agent_invocations.tenant_id, agent_invocations.run_id, agent_invocations.attempt_id, agent_invocations.id],
  }),
  foreignKey({
    name: 'tool_invocation_tool',
    columns: [table.tenant_id, table.tool_id],
    foreignColumns: [tools.tenant_id, tools.id],
  }),
  foreignKey({
    name: 'tool_invocation_server',
    columns: [table.tenant_id, table.server_id],
    foreignColumns: [mcp_servers.tenant_id, mcp_servers.id],
  }),
  foreignKey({
    name: 'tool_invocation_retry',
    columns: [table.tenant_id, table.run_id, table.retry_of],
    foreignColumns: [table.tenant_id, table.run_id, table.id],
  }),
  check('tool_invocation_identity_shape', sql`(${table.tool_id} IS NULL) = (${table.server_id} IS NULL)
    AND (${table.retry_of} IS NULL OR ${table.operation_id} = ${table.retry_of})
    AND (${table.operation_id} IS NULL OR ${table.operation_id} = coalesce(${table.retry_of}, ${table.id}))`),
  check('tool_invocation_status', sql`${table.status} IN ('STARTED','COMPLETED','FAILED','UNKNOWN')
    AND (${table.status} = 'STARTED') = (${table.completed_at} IS NULL)`),
]);

export const model_invocations = pgTable('model_invocations', {
  ...identity,
  parent_id: uuid('parent_id').notNull(),
  model: text('model').notNull(),
  response_id: text('response_id'),
  input_tokens: integer('input_tokens'),
  output_tokens: integer('output_tokens'),
  total_tokens: integer('total_tokens'),
}, (table) => [
  unique('model_invocation_history').on(table.tenant_id, table.run_id, table.id),
  foreignKey({
    name: 'model_invocation_parent',
    columns: [table.tenant_id, table.run_id, table.attempt_id, table.parent_id],
    foreignColumns: [agent_invocations.tenant_id, agent_invocations.run_id, agent_invocations.attempt_id, agent_invocations.id],
  }),
  check('model_invocation_status', sql`${table.status} IN ('STARTED','COMPLETED','FAILED','UNKNOWN')
    AND (${table.status} = 'STARTED') = (${table.completed_at} IS NULL)`),
  check('model_invocation_usage', sql`${table.input_tokens} >= 0 AND ${table.output_tokens} >= 0 AND ${table.total_tokens} >= 0`),
]);
