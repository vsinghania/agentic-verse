import { sql } from 'drizzle-orm';
import { bigint, check, jsonb, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

import { tenants } from '../../tenant/repositories/tenant.schema.js';
import { TARGET_PRODUCTS } from '../tenant_mapping.types.js';

export const tenant_mappings = pgTable('tenant_mappings', {
  id: uuid('id').primaryKey().default(sql`uuidv7()`),
  tenant_id: uuid('tenant_id').notNull().references(() => tenants.id),
  target_product: text('target_product', { enum: TARGET_PRODUCTS }).notNull(),
  target_tenant_id: text('target_tenant_id').notNull(),
  status: text('status', { enum: ['active', 'disabled'] }).notNull().default('active'),
  configuration: jsonb('configuration').notNull(),
  encrypted_credentials: text('encrypted_credentials').notNull(),
  encryption_key_id: text('encryption_key_id').notNull(),
  revision: bigint('revision', { mode: 'bigint' }).notNull().default(sql`1`),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('tenant_mappings_tenant_product_unique').on(table.tenant_id, table.target_product),
  unique('tenant_mappings_product_target_unique').on(table.target_product, table.target_tenant_id),
  check('tenant_mappings_product_valid', sql`${table.target_product} IN ('el_capitan')`),
  check('tenant_mappings_target_valid', sql`length(${table.target_tenant_id}) BETWEEN 1 AND 128`),
  check('tenant_mappings_status_valid', sql`${table.status} IN ('active', 'disabled')`),
  check('tenant_mappings_revision_positive', sql`${table.revision} > 0`),
  check('tenant_mappings_configuration_valid', sql`jsonb_typeof(${table.configuration}) = 'object'
    AND octet_length(${table.configuration}::text) <= 8192`),
  check('tenant_mappings_credentials_valid', sql`length(${table.encrypted_credentials}) BETWEEN 1 AND 8192
    AND length(${table.encryption_key_id}) BETWEEN 1 AND 64`),
]);
