import { and, eq, getTableColumns, gt, inArray, notInArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { Transactional } from '../../lib/decorators/transaction_decorators.js';
import type { ConnectionProviderInterface, TransactionManagerInterface } from '../../platform/transaction/transaction_interface.js';

import { mcp_servers } from '../../mcp_server/repositories/mcp_server.schema.js';
import type { DiscoveredTool, ToolListQuery, ToolPatch } from '../tool.types.js';
import { tools } from './tool.schema.js';
import type { ToolRepositoryInterface } from './tool_repository_interface.js';

export class ToolRepository implements ToolRepositoryInterface {
  constructor(
    private readonly connections: ConnectionProviderInterface<NodePgDatabase>,
    private readonly transactions: TransactionManagerInterface,
  ) {}

  async reconcileCatalogue(
    tenant_id: string,
    server_id: string,
    catalogue: DiscoveredTool[],
  ): Promise<void> {
    if (catalogue.length > 0) {
      const records = catalogue.map((tool) => ({
        ...tool,
        tenant_id,
        mcp_server_id: server_id,
        type: 'mcp' as const,
      }));
      await this.connections.getConnection().insert(tools).values(records).onConflictDoUpdate({
        target: [tools.tenant_id, tools.mcp_server_id, tools.native_name],
        set: {
          description: sql`excluded.description`,
          input_schema: sql`excluded.input_schema`,
          output_schema: sql`excluded.output_schema`,
          idempotency_key_supported: sql`${tools.idempotency_key_supported}
            AND ${tools.input_schema} = excluded.input_schema`,
          available: true,
          updated_at: sql`now()`,
        },
      });
    }
    const names = catalogue.map((tool) => tool.native_name);
    await this.connections.getConnection().update(tools).set({ available: false, updated_at: sql`now()` }).where(and(
      eq(tools.tenant_id, tenant_id),
      eq(tools.mcp_server_id, server_id),
      eq(tools.available, true),
      names.length > 0 ? notInArray(tools.native_name, names) : undefined,
    ));
  }

  async resetIdempotencySupport(tenant_id: string, server_id: string): Promise<void> {
    await this.connections.getConnection().update(tools)
      .set({ idempotency_key_supported: false, updated_at: sql`now()` })
      .where(and(
        eq(tools.tenant_id, tenant_id),
        eq(tools.mcp_server_id, server_id),
        eq(tools.idempotency_key_supported, true),
      ));
  }

  async findToolIds(tenant_id: string, ids: string[]) {
    return this.connections.getConnection().select({ id: tools.id }).from(tools)
      .where(and(eq(tools.tenant_id, tenant_id), inArray(tools.id, ids)));
  }

  async listTools(tenant_id: string, page: ToolListQuery) {
    return this.selectWithServer().where(and(
      eq(tools.tenant_id, tenant_id),
      page.mcp_server_id ? eq(tools.mcp_server_id, page.mcp_server_id) : undefined,
      page.after ? gt(tools.id, page.after) : undefined,
    )).orderBy(tools.id).limit(page.limit + 1);
  }

  async findTool(tenant_id: string, id: string) {
    const [tool] = await this.selectWithServer()
      .where(and(eq(tools.tenant_id, tenant_id), eq(tools.id, id)));
    return tool;
  }

  async updateTool(tenant_id: string, id: string, input: ToolPatch) {
    const [tool] = await this.connections.getConnection().update(tools).set({ ...input, updated_at: sql`now()` })
      .where(and(eq(tools.tenant_id, tenant_id), eq(tools.id, id))).returning({ id: tools.id });
    return tool && this.findTool(tenant_id, tool.id);
  }

  @Transactional((repository: ToolRepository) => repository.transactions)
  async updateToolAtRevision(
    tenant_id: string,
    id: string,
    server: { id: string; revision: number },
    input: ToolPatch,
  ) {
    // Reconciliation also locks the server before its tools. A waiting lock rechecks the revision after that commit.
    const [current] = await this.connections.requireTransaction().select({ id: mcp_servers.id }).from(mcp_servers)
      .where(and(
        eq(mcp_servers.tenant_id, tenant_id),
        eq(mcp_servers.id, server.id),
        eq(mcp_servers.revision, server.revision),
      )).for('share');
    return current && this.updateTool(tenant_id, id, input);
  }

  private selectWithServer() {
    return this.connections.getConnection().select({
      ...getTableColumns(tools),
      server_status: mcp_servers.status,
      server_revision: mcp_servers.revision,
    }).from(tools)
      .leftJoin(mcp_servers, and(eq(mcp_servers.tenant_id, tools.tenant_id), eq(mcp_servers.id, tools.mcp_server_id)));
  }
}
