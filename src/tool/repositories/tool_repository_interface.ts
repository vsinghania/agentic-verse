import type { DiscoveredTool, ToolListQuery, ToolPatch, ToolWithServerStatus } from '../tool.types.js';

export interface ToolLookup {
  findToolIds(tenant_id: string, ids: string[]): Promise<{ id: string }[]>;
}

export interface ToolCatalogueWriter {
  /** Preserves owner settings, except an idempotency attestation whose input schema changed. */
  reconcileCatalogue(tenant_id: string, server_id: string, catalogue: DiscoveredTool[]): Promise<void>;
  /** Clears every attestation for the server, including those of unavailable tools. */
  resetIdempotencySupport(tenant_id: string, server_id: string): Promise<void>;
}

export interface ToolRepositoryInterface extends ToolLookup, ToolCatalogueWriter {
  listTools(tenant_id: string, page: ToolListQuery): Promise<ToolWithServerStatus[]>;
  findTool(tenant_id: string, id: string): Promise<ToolWithServerStatus | undefined>;
  updateTool(tenant_id: string, id: string, input: ToolPatch): Promise<ToolWithServerStatus | undefined>;
  /** Updates only while the server retains the given revision, so no catalogue or connection change can interleave. */
  updateToolAtRevision(
    tenant_id: string,
    id: string,
    server: { id: string; revision: number },
    input: ToolPatch,
  ): Promise<ToolWithServerStatus | undefined>;
}
