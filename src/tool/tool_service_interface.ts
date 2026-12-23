import type { Page } from '../lib/pagination.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import type { ToolDetail, ToolListQuery, ToolPatch } from './tool.types.js';

export interface ToolCatalogueReader {
  listTools(context: TenantContext, page: ToolListQuery): Promise<Page<ToolDetail>>;
}

export interface ToolServiceInterface extends ToolCatalogueReader {
  getTool(context: TenantContext, id: string): Promise<ToolDetail>;
  updateTool(context: TenantContext, id: string, patch: ToolPatch): Promise<ToolDetail>;
}
