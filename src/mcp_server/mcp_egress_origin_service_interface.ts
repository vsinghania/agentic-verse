import type { Page, PageQuery } from '../lib/pagination.js';
import type { McpEgressOrigin, McpEgressOriginInput, McpEgressOriginPatch } from './mcp_egress_origin.types.js';

/** Deployment security policy. The caller has authenticated an operator. */
export interface McpEgressOriginServiceInterface {
  approveOrigin(input: McpEgressOriginInput): Promise<McpEgressOrigin>;
  listOrigins(page: PageQuery): Promise<Page<McpEgressOrigin>>;
  updateOrigin(id: string, patch: McpEgressOriginPatch): Promise<McpEgressOrigin>;
}
