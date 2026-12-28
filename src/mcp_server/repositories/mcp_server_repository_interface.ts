import type { PageQuery } from '../../lib/pagination.js';
import type { DiscoveredTool } from '../../tool/tool.types.js';
import type { McpServerInput, McpServerRecord } from '../mcp_server.types.js';

export interface McpServerLookup {
  findServer(tenant_id: string, id: string): Promise<McpServerRecord | undefined>;
}

export interface McpServerRepositoryInterface extends McpServerLookup {
  createServer(tenant_id: string, input: McpServerInput, catalogue: DiscoveredTool[]): Promise<McpServerRecord>;
  replaceCatalogue(
    tenant_id: string,
    id: string,
    revision: number,
    input: McpServerInput,
    catalogue: DiscoveredTool[],
  ): Promise<McpServerRecord | undefined>;
  updateMetadata(
    tenant_id: string,
    id: string,
    revision: number,
    name: string | undefined,
    status: 'disabled' | undefined,
  ): Promise<McpServerRecord | undefined>;
  listServers(tenant_id: string, page: PageQuery): Promise<McpServerRecord[]>;
}
