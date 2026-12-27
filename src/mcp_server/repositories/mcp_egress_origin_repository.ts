import { and, eq, gt, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { PageQuery } from '../../lib/pagination.js';
import { PostgresError } from '../../platform/database/postgres_error.js';
import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';
import { mcp_egress_origins } from './mcp_egress_origin.schema.js';
import type { McpEgressOriginRepositoryInterface } from './mcp_egress_origin_repository_interface.js';

export class McpEgressOriginRepository implements McpEgressOriginRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async isOriginEnabled(origin: string) {
    const [approved] = await this.connections.getConnection().select({ id: mcp_egress_origins.id })
      .from(mcp_egress_origins)
      .where(and(eq(mcp_egress_origins.origin, origin), eq(mcp_egress_origins.enabled, true)));
    return approved !== undefined;
  }

  async createOrigin(origin: string) {
    try {
      const [created] = await this.connections.getConnection().insert(mcp_egress_origins).values({ origin }).returning();
      if (!created) {
        throw new Error('MCP origin creation returned no row');
      }
      return created;
    } catch (error) {
      if (PostgresError.isConstraint(error, '23505', 'mcp_egress_origins_origin_unique')) {
        return null;
      }
      throw error;
    }
  }

  async listOrigins(page: PageQuery) {
    return this.connections.getConnection().select().from(mcp_egress_origins)
      .where(page.after ? gt(mcp_egress_origins.id, page.after) : undefined)
      .orderBy(mcp_egress_origins.id).limit(page.limit + 1);
  }

  async updateOrigin(id: string, enabled: boolean) {
    const [updated] = await this.connections.getConnection().update(mcp_egress_origins)
      .set({ enabled, updated_at: sql`now()` }).where(eq(mcp_egress_origins.id, id)).returning();
    return updated;
  }
}
