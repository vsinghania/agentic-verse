import type { Page, PageQuery } from '../lib/pagination.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import type { McpEgressOrigin, McpEgressOriginInput, McpEgressOriginPatch } from './mcp_egress_origin.types.js';

export interface McpEgressOriginServiceInterface {
  approveOrigin(context: TenantContext, input: McpEgressOriginInput): Promise<McpEgressOrigin>;
  listOrigins(context: TenantContext, page: PageQuery): Promise<Page<McpEgressOrigin>>;
  updateOrigin(context: TenantContext, id: string, patch: McpEgressOriginPatch): Promise<McpEgressOrigin>;
}
