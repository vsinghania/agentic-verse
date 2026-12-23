import type { DiscoveredTool, ToolListQuery, ToolPatch, ToolWithServerStatus } from '../tool.types.js';

export interface ToolLookup {
  findToolIds(tenant_id: string, ids: string[]): Promise<{ id: string }[]>;
}

export interface ToolRepositoryInterface extends ToolLookup {
  reconcileCatalogue(tenant_id: string, server_id: string, catalogue: DiscoveredTool[]): Promise<void>;
  listTools(tenant_id: string, page: ToolListQuery): Promise<ToolWithServerStatus[]>;
  findTool(tenant_id: string, id: string): Promise<ToolWithServerStatus | undefined>;
  updateTool(tenant_id: string, id: string, input: ToolPatch): Promise<ToolWithServerStatus | undefined>;
}
