import { Transactional } from '../lib/decorators/transaction_decorators.js';
import { Pagination } from '../lib/pagination.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/app_error.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { TenantContext, TenantIdentity } from '../tenant/tenant.types.js';
import type { TenantLockInterface } from '../tenant/tenant_lock_interface.js';
import type { ToolRepositoryInterface } from './repositories/tool_repository_interface.js';
import type { ExecutableTool, ToolDetail, ToolListQuery, ToolPatch, ToolWithServerStatus } from './tool.types.js';
import { ToolInputSchema } from './tool_input_schema.js';
import type { ExecutableToolLookup, ToolServiceInterface } from './tool_service_interface.js';

export class ToolService implements ToolServiceInterface, ExecutableToolLookup {
  constructor(
    private readonly repository: ToolRepositoryInterface,
    private readonly tenant_lock: TenantLockInterface,
    private readonly transactions: TransactionManagerInterface,
  ) {}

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

  async findExecutableTool(tenant: TenantIdentity, id: string): Promise<ExecutableTool | undefined> {
    const tool = await this.repository.findTool(tenant.tenant_id, id);
    if (!tool?.mcp_server_id || !tool.enabled || !tool.available || tool.server_status !== 'active') {
      return undefined;
    }
    if (!ToolInputSchema.isSupported(tool.input_schema, tool.idempotency_key_supported)) {
      return undefined;
    }
    return {
      id: tool.id,
      mcp_server_id: tool.mcp_server_id,
      native_name: tool.native_name,
      description: tool.description,
      input_schema: tool.input_schema,
      retry_safety: tool.retry_safety,
      idempotency_key_supported: tool.idempotency_key_supported,
    };
  }

  @Transactional((service: ToolService) => service.transactions)
  async updateTool(context: TenantContext, id: string, patch: ToolPatch) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    if (patch.idempotency_key_supported) {
      return this.attestIdempotencySupport(context, id, patch);
    }
    const tool = await this.repository.updateTool(context.tenant_id, id, patch);
    if (!tool) {
      throw new NotFoundError();
    }
    return this.describeTool(tool);
  }

  private async attestIdempotencySupport(context: TenantContext, id: string, patch: ToolPatch) {
    const tool = await this.repository.findTool(context.tenant_id, id);
    if (!tool) {
      throw new NotFoundError();
    }
    const { mcp_server_id, server_revision } = tool;
    if (tool.type !== 'mcp' || mcp_server_id === null || server_revision === null ||
        !ToolInputSchema.isSupported(tool.input_schema, true)) {
      throw new ValidationError('Tool does not declare a supported idempotency key contract');
    }
    const server = { id: mcp_server_id, revision: server_revision };
    const updated = await this.repository.updateToolAtRevision(context.tenant_id, id, server, patch);
    if (!updated) {
      throw new ConflictError('MCP server changed while validating the tool contract');
    }
    return this.describeTool(updated);
  }

  private describeTool(tool: ToolWithServerStatus): ToolDetail {
    const { server_status, server_revision: _revision, ...record } = tool;
    if (!record.enabled || server_status === 'disabled') {
      return { ...record, status: 'disabled' };
    }
    const status = record.available ? 'available' : 'unavailable';
    return { ...record, status };
  }
}
