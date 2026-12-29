import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

import { tenants } from '../../tenant/repositories/tenant.schema.js';
import { tenant_api_keys } from '../../tenant/repositories/tenant_api_key.schema.js';

export const tenant_provisionings = pgTable('tenant_provisionings', {
  // Belongs to the operation and not to an operator key, so a retry still matches after that key is rotated.
  idempotency_key: text('idempotency_key').primaryKey(),
  tenant_id: uuid('tenant_id').notNull().unique().references(() => tenants.id),
  request_fingerprint: text('request_fingerprint').notNull(),
  fingerprint_key_id: text('fingerprint_key_id').notNull(),
  initial_key_id: uuid('initial_key_id').references(() => tenant_api_keys.id),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completed_at: timestamp('completed_at', { withTimezone: true }),
}, (table) => [
  check('tenant_provisionings_key_valid', sql`${table.idempotency_key} ~ '^[!-~]{1,128}$'`),
  check('tenant_provisionings_fingerprint_valid', sql`${table.request_fingerprint} ~ '^[0-9a-f]{64}$'
    AND length(${table.fingerprint_key_id}) BETWEEN 1 AND 64`),
  check('tenant_provisionings_completion_valid', sql`(${table.completed_at} IS NULL) = (${table.initial_key_id} IS NULL)`),
]);
