import { sql } from 'drizzle-orm';
import { boolean, check, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

export const mcp_egress_origins = pgTable('mcp_egress_origins', {
  id: uuid('id').primaryKey().default(sql`uuidv7()`),
  origin: text('origin').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  unique('mcp_egress_origins_origin_unique').on(table.origin),
  check('mcp_egress_origins_origin_valid', sql`length(${table.origin}) BETWEEN 1 AND 512`),
]);
