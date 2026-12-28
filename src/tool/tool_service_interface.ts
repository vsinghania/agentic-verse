import type { Page } from '../lib/pagination.js';
import type { TenantContext, TenantIdentity } from '../tenant/tenant.types.js';
import type { ExecutableTool, ToolDetail, ToolListQuery, ToolPatch } from './tool.types.js';

export interface ToolCatalogueReader {
  listTools(context: TenantContext, page: ToolListQuery): Promise<Page<ToolDetail>>;
}

export interface ExecutableToolLookup {
  /** Returns nothing when the tool is disabled, unavailable or has a schema that workers cannot execute. */
  findExecutableTool(tenant: TenantIdentity, id: string): Promise<ExecutableTool | undefined>;
}

export interface ToolServiceInterface extends ToolCatalogueReader {
  getTool(context: TenantContext, id: string): Promise<ToolDetail>;
  updateTool(context: TenantContext, id: string, patch: ToolPatch): Promise<ToolDetail>;
}
