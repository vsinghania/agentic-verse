import { ConflictError, ForbiddenError, NotFoundError } from '../lib/app_error.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import type { McpOriginPolicy } from './mcp_discovery_interface.js';
import type { McpEgressOriginInput, McpEgressOriginPatch } from './mcp_egress_origin.types.js';
import type { McpEgressOriginServiceInterface } from './mcp_egress_origin_service_interface.js';
import type { McpEgressOriginRepositoryInterface } from './repositories/mcp_egress_origin_repository_interface.js';

export class McpEgressOriginService implements McpEgressOriginServiceInterface {
  constructor(
    private readonly repository: McpEgressOriginRepositoryInterface,
    private readonly policy: McpOriginPolicy,
  ) {}

  async approveOrigin(context: TenantContext, input: McpEgressOriginInput) {
    this.requirePlatform(context);
    this.policy.requireOrigin(input.origin);
    const created = await this.repository.createOrigin(input.origin);
    if (!created) {
      throw new ConflictError('MCP origin is already registered');
    }
    return created;
  }

  async listOrigins(context: TenantContext, page: PageQuery) {
    this.requirePlatform(context);
    return Pagination.fromRows(await this.repository.listOrigins(page), page.limit);
  }

  async updateOrigin(context: TenantContext, id: string, patch: McpEgressOriginPatch) {
    this.requirePlatform(context);
    const updated = await this.repository.updateOrigin(id, patch.enabled);
    if (!updated) {
      throw new NotFoundError();
    }
    return updated;
  }

  private requirePlatform(context: TenantContext): void {
    if (context.kind !== 'platform') {
      throw new ForbiddenError('MCP origins are managed by the platform tenant');
    }
  }
}
