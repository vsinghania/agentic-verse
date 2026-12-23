import { Pagination } from '../lib/pagination.js';
import { NotFoundError } from '../lib/app_error.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import type { ToolRepositoryInterface } from './repositories/tool_repository_interface.js';
import type { ToolDetail, ToolListQuery, ToolPatch, ToolWithServerStatus } from './tool.types.js';
import type { ToolServiceInterface } from './tool_service_interface.js';

export class ToolService implements ToolServiceInterface {
  constructor(private readonly repository: ToolRepositoryInterface) {}

  async listTools(context: TenantContext, page: ToolListQuery) {
    const rows = await this.repository.listTools(context.tenant_id, page);
    return Pagination.fromRows(rows.map((tool) => this.describeTool(tool)), page.limit);
  }

  async getTool(context: TenantContext, id: string) {
    const tool = await this.repository.findTool(context.tenant_id, id);
    if (!tool) {
      throw new NotFoundError();
    }
    return this.describeTool(tool);
  }

  async updateTool(context: TenantContext, id: string, patch: ToolPatch) {
    const tool = await this.repository.updateTool(context.tenant_id, id, patch);
    if (!tool) {
      throw new NotFoundError();
    }
    return this.describeTool(tool);
  }

  private describeTool(tool: ToolWithServerStatus): ToolDetail {
    const { server_status, ...record } = tool;
    if (!record.enabled || server_status === 'disabled') {
      return { ...record, status: 'disabled' };
    }
    const status = record.available ? 'available' : 'unavailable';
    return { ...record, status };
  }
}
