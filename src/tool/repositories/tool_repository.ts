import { and, eq, getTableColumns, gt, inArray, notInArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';

import { mcp_servers } from '../../mcp_server/repositories/mcp_server.schema.js';
import type { DiscoveredTool, ToolListQuery, ToolPatch } from '../tool.types.js';
import { tools } from './tool.schema.js';
import type { ToolRepositoryInterface } from './tool_repository_interface.js';

export class ToolRepository implements ToolRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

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

  private selectWithServer() {
    return this.connections.getConnection().select({ ...getTableColumns(tools), server_status: mcp_servers.status }).from(tools)
      .leftJoin(mcp_servers, and(eq(mcp_servers.tenant_id, tools.tenant_id), eq(mcp_servers.id, tools.mcp_server_id)));
  }
}
