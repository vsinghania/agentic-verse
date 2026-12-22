import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

import { credentials } from '../../credential/repositories/credential.schema.js';
import { subjects } from '../../subject/repositories/subject.schema.js';
import { tenants } from '../../tenant/repositories/tenant.schema.js';

export const mcp_servers = pgTable('mcp_servers', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenant_id: uuid('tenant_id').notNull().references(() => tenants.id),
  name: text('name').notNull(),
  endpoint_url: text('endpoint_url').notNull(),
  status: text('status', { enum: ['active', 'disabled'] }).notNull().default('active'),
  transport: text('transport', { enum: ['streamable_http'] }).notNull().default('streamable_http'),
  auth_scope: text('auth_scope', { enum: ['none', 'tenant', 'subject'] }).notNull(),
  auth_mechanism: text('auth_mechanism', { enum: ['bearer', 'api_key'] }),
  credential_id: uuid('credential_id'),
  discovery_subject_id: uuid('discovery_subject_id'),
  binding_key: text('binding_key'),
  revision: integer('revision').notNull().default(1),
  discovered_at: timestamp('discovered_at', { withTimezone: true }).notNull().defaultNow(),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('mcp_servers_tenant_identity').on(table.tenant_id, table.id),
  index('mcp_servers_list').on(table.tenant_id, table.id),
  foreignKey({
    name: 'mcp_servers_credential_tenant_fk',
    columns: [table.tenant_id, table.credential_id],
    foreignColumns: [credentials.tenant_id, credentials.id],
  }),
  foreignKey({
    name: 'mcp_servers_subject_tenant_fk',
    columns: [table.tenant_id, table.discovery_subject_id],
    foreignColumns: [subjects.tenant_id, subjects.id],
  }),
  check('mcp_servers_status_valid', sql`${table.status} IN ('active', 'disabled')`),
  check('mcp_servers_transport_valid', sql`${table.transport} = 'streamable_http'`),
  check('mcp_servers_revision_valid', sql`${table.revision} > 0`),
  check('mcp_servers_auth_valid', sql`(
    (${table.auth_scope} = 'none' AND ${table.auth_mechanism} IS NULL AND ${table.credential_id} IS NULL
      AND ${table.discovery_subject_id} IS NULL AND ${table.binding_key} IS NULL)
    OR
    (${table.auth_scope} = 'tenant' AND ${table.auth_mechanism} IS NOT NULL AND ${table.credential_id} IS NOT NULL
      AND ${table.discovery_subject_id} IS NULL AND ${table.binding_key} IS NULL)
    OR
    (${table.auth_scope} = 'subject' AND ${table.auth_mechanism} IS NOT NULL AND ${table.credential_id} IS NULL
      AND ${table.discovery_subject_id} IS NOT NULL AND ${table.binding_key} IS NOT NULL)
  ) AND (${table.auth_mechanism} IS NULL OR ${table.auth_mechanism} IN ('bearer', 'api_key'))`),
]);
