import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

import { mcp_servers } from '../../mcp_server/repositories/mcp_server.schema.js';
import { tenants } from '../../tenant/repositories/tenant.schema.js';

export const tools = pgTable('tools', {
  id: uuid('id').default(sql`uuidv7()`).primaryKey(),
  tenant_id: uuid('tenant_id').notNull().references(() => tenants.id),
  type: text('type', { enum: ['mcp', 'built_in'] }).notNull(),
  mcp_server_id: uuid('mcp_server_id'),
  native_name: text('native_name').notNull(),
  description: text('description'),
  input_schema: jsonb('input_schema').$type<Record<string, unknown>>().notNull(),
  output_schema: jsonb('output_schema').$type<Record<string, unknown>>(),
  retry_safety: text('retry_safety', { enum: ['read_only', 'idempotent', 'non_idempotent', 'unknown'] })
    .notNull().default('unknown'),
  idempotency_key_supported: boolean('idempotency_key_supported').notNull().default(false),
  available: boolean('available').notNull().default(true),
  enabled: boolean('enabled').notNull().default(true),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('tools_tenant_identity').on(table.tenant_id, table.id),
  unique('tools_server_native_name').on(table.tenant_id, table.mcp_server_id, table.native_name),
  index('tools_list').on(table.tenant_id, table.id),
  foreignKey({
    name: 'tools_mcp_server_tenant_fk',
    columns: [table.tenant_id, table.mcp_server_id],
    foreignColumns: [mcp_servers.tenant_id, mcp_servers.id],
  }),
  check('tools_type_valid', sql`(${table.type} = 'mcp' AND ${table.mcp_server_id} IS NOT NULL)
    OR (${table.type} = 'built_in' AND ${table.mcp_server_id} IS NULL)`),
  check('tools_retry_safety_valid', sql`${table.retry_safety} IN ('read_only', 'idempotent', 'non_idempotent', 'unknown')`),
  check('tools_idempotency_key_valid', sql`NOT ${table.idempotency_key_supported} OR ${table.type} = 'mcp'`),
  check('tools_input_schema_object', sql`jsonb_typeof(${table.input_schema}) = 'object'`),
  check('tools_output_schema_object', sql`${table.output_schema} IS NULL OR jsonb_typeof(${table.output_schema}) = 'object'`),
]);
