import type { Page, PageQuery } from '../lib/pagination.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import type { ToolDetail } from '../tool/tool.types.js';
import type { McpServerInput, McpServerPatch, McpServerRecord } from './mcp_server.types.js';

export interface McpServerServiceInterface {
  registerServer(context: TenantContext, input: McpServerInput): Promise<McpServerRecord>;
  listServers(context: TenantContext, page: PageQuery): Promise<Page<McpServerRecord>>;
  getServer(context: TenantContext, id: string): Promise<McpServerRecord>;
  listServerTools(context: TenantContext, id: string, page: PageQuery): Promise<Page<ToolDetail>>;
  updateServer(context: TenantContext, id: string, patch: McpServerPatch): Promise<McpServerRecord>;
  refreshServer(context: TenantContext, id: string): Promise<McpServerRecord>;
}
