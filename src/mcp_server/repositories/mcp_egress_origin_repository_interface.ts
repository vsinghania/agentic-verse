import type { PageQuery } from '../../lib/pagination.js';
import type { McpEgressOrigin } from '../mcp_egress_origin.types.js';

export interface McpEgressOriginLookup {
  isOriginEnabled(origin: string): Promise<boolean>;
}

export interface McpEgressOriginRepositoryInterface extends McpEgressOriginLookup {
  /** Returns null when the origin already exists in either state. */
  createOrigin(origin: string): Promise<McpEgressOrigin | null>;
  listOrigins(page: PageQuery): Promise<McpEgressOrigin[]>;
  updateOrigin(id: string, enabled: boolean): Promise<McpEgressOrigin | undefined>;
}
