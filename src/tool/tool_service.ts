import { Pagination } from '../lib/pagination.js';
import { ServiceError } from '../lib/service_error.js';
import type { TenantContext } from '../tenant/types/tenant.types.js';
import type { ToolRepository } from './repositories/tool_repository.js';
import type { ToolListQuery, ToolPatch } from './tool.types.js';

type ToolRecord = NonNullable<Awaited<ReturnType<ToolRepository['findTool']>>>;

export class ToolService {
  constructor(private readonly repository: ToolRepository) {}

  async listTools(context: TenantContext, page: ToolListQuery) {
    const rows = await this.repository.listTools(context.tenant_id, page);
    return Pagination.fromRows(rows.map((tool) => this.describeTool(tool)), page.limit);
  }

  async getTool(context: TenantContext, id: string) {
    const tool = await this.repository.findTool(context.tenant_id, id);
    if (!tool) {
      throw new ServiceError('not_found');
    }
    return this.describeTool(tool);
  }

  async updateTool(context: TenantContext, id: string, patch: ToolPatch) {
    const tool = await this.repository.updateTool(context.tenant_id, id, patch);
    if (!tool) {
      throw new ServiceError('not_found');
    }
    return this.describeTool(tool);
  }

  private describeTool(tool: ToolRecord) {
    const { server_status, ...record } = tool;
    if (!record.enabled || server_status === 'disabled') {
      return { ...record, status: 'disabled' as const };
    }
    const status = record.available ? 'available' : 'unavailable';
    return { ...record, status };
  }
}
