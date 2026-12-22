import { sql } from 'drizzle-orm';
import { check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import type { PgTableExtraConfigValue } from 'drizzle-orm/pg-core';

import { tenants } from '../../tenant/repositories/tenant.schema.js';
import type { AgentConfig } from '../types/agent.types.js';

export const agents = pgTable('agents', {
  id: uuid('id').primaryKey(),
  tenant_id: uuid('tenant_id').notNull().references(() => tenants.id),
  name: text('name').notNull(),
  description: text('description'),
  status: text('status', { enum: ['active', 'disabled'] }).notNull().default('active'),
  default_version_id: uuid('default_version_id').notNull(),
  source_agent_id: uuid('source_agent_id'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
  unique('agents_tenant_identity').on(table.tenant_id, table.id),
  unique('agents_source_identity').on(table.tenant_id, table.source_agent_id),
  index('agents_list').on(table.tenant_id, table.id),
  foreignKey({
    name: 'agents_source_fk',
    columns: [table.source_agent_id],
    foreignColumns: [table.id],
  }),
  foreignKey({
    name: 'agents_default_version_fk',
    columns: [table.tenant_id, table.id, table.default_version_id],
    foreignColumns: [agent_versions.tenant_id, agent_versions.agent_id, agent_versions.id],
  }),
  check('agents_name_valid', sql`length(btrim(${table.name})) BETWEEN 1 AND 120`),
  check('agents_status_valid', sql`${table.status} IN ('active', 'disabled')`),
]);

export const agent_versions = pgTable('agent_versions', {
  id: uuid('id').primaryKey(),
  tenant_id: uuid('tenant_id').notNull(),
  agent_id: uuid('agent_id').notNull(),
  version: integer('version').notNull(),
  config: jsonb('config').$type<AgentConfig>().notNull(),
  source_agent_version_id: uuid('source_agent_version_id'),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
  unique('agent_versions_tenant_identity').on(table.tenant_id, table.agent_id, table.id),
  unique('agent_versions_ordinal').on(table.tenant_id, table.agent_id, table.version),
  unique('agent_versions_source_identity').on(table.tenant_id, table.agent_id, table.source_agent_version_id),
  foreignKey({
    name: 'agent_versions_agent_tenant_fk',
    columns: [table.tenant_id, table.agent_id],
    foreignColumns: [agents.tenant_id, agents.id],
  }),
  foreignKey({
    name: 'agent_versions_source_fk',
    columns: [table.source_agent_version_id],
    foreignColumns: [table.id],
  }),
  check('agent_versions_ordinal_valid', sql`${table.version} > 0`),
  check('agent_versions_config_object', sql`jsonb_typeof(${table.config}) = 'object'`),
]);

export type AgentRecord = typeof agents.$inferSelect;
export type AgentVersion = typeof agent_versions.$inferSelect;
