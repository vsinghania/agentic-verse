import type { CredentialService } from '../credential/credential_service.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { ServiceError } from '../lib/service_error.js';
import type { McpEgressPolicy } from '../platform/security/mcp_egress_policy.js';
import type { TenantContext } from '../tenant/types/tenant.types.js';
import type { ToolService } from '../tool/tool_service.js';
import type { McpDiscovery } from './adapters/mcp_discovery.js';
import type { McpAuthBinding, McpServerInput, McpServerPatch } from './mcp_server.types.js';
import type { McpServerRepository } from './repositories/mcp_server_repository.js';

export class McpServerService {
  constructor(
    private readonly repository: McpServerRepository,
    private readonly credentials: CredentialService,
    private readonly tools: ToolService,
    private readonly egress: McpEgressPolicy,
    private readonly discovery: Pick<McpDiscovery, 'discover'>,
  ) {}

  async registerServer(context: TenantContext, input: McpServerInput) {
    const endpoint = this.egress.requireEndpoint(input.endpoint_url);
    const headers = await this.resolveHeaders(context, endpoint.origin, input.auth);
    const catalogue = await this.discovery.discover(endpoint, headers);
    return this.repository.createServer(context.tenant_id, { ...input, endpoint_url: endpoint.href }, catalogue);
  }

  async listServers(context: TenantContext, page: PageQuery) {
    return Pagination.fromRows(await this.repository.listServers(context.tenant_id, page), page.limit);
  }

  async getServer(context: TenantContext, id: string) {
    const server = await this.repository.findServer(context.tenant_id, id);
    if (!server) {
      throw new ServiceError('not_found');
    }
    return server;
  }

  async listServerTools(context: TenantContext, id: string, page: PageQuery) {
    await this.getServer(context, id);
    return this.tools.listTools(context, { ...page, mcp_server_id: id });
  }

  async updateServer(context: TenantContext, id: string, patch: McpServerPatch) {
    const current = await this.getServer(context, id);
    if (patch.endpoint_url === undefined && patch.auth === undefined && patch.status !== 'active') {
      const updated = await this.repository.updateMetadata(
        context.tenant_id, id, current.revision, patch.name, patch.status,
      );
      if (!updated) {
        throw new ServiceError('conflict');
      }
      return updated;
    }
    if (patch.status === 'disabled') {
      throw new ServiceError('invalid_input', 'Disable the server separately from connection changes');
    }
    if (current.status === 'disabled' && patch.status !== 'active') {
      throw new ServiceError('conflict', 'Activate this MCP server to change its connection');
    }

    return this.reconcileServer(context, id, current.revision, {
      name: patch.name ?? current.name,
      endpoint_url: patch.endpoint_url ?? current.endpoint_url,
      auth: patch.auth ?? current.auth,
    });
  }

  async refreshServer(context: TenantContext, id: string) {
    const server = await this.getServer(context, id);
    if (server.status === 'disabled') {
      throw new ServiceError('conflict', 'MCP server is disabled');
    }
    return this.reconcileServer(context, id, server.revision, server);
  }

  private async reconcileServer(context: TenantContext, id: string, revision: number, input: McpServerInput) {
    const endpoint = this.egress.requireEndpoint(input.endpoint_url);
    const headers = await this.resolveHeaders(context, endpoint.origin, input.auth);
    const catalogue = await this.discovery.discover(endpoint, headers);
    const updated = await this.repository.replaceCatalogue(
      context.tenant_id, id, revision, { ...input, endpoint_url: endpoint.href }, catalogue,
    );
    if (!updated) {
      throw new ServiceError('conflict', 'MCP server changed during discovery');
    }
    return updated;
  }

  private resolveHeaders(context: TenantContext, origin: string, auth: McpAuthBinding): Promise<Headers> {
    if (auth.scope === 'none') {
      return Promise.resolve(new Headers());
    }
    if (auth.scope === 'tenant') {
      return this.credentials.resolveCredential(context, auth, origin);
    }
    return this.credentials.resolveCredential(context, {
      scope: 'subject',
      subject_id: auth.discovery_subject_id,
      binding_key: auth.binding_key,
      mechanism: auth.mechanism,
    }, origin);
  }
}
