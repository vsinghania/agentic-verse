import type { CredentialResolver } from '../credential/credential_service_interface.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { ConflictError, NotFoundError, ValidationError } from '../lib/app_error.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import type { TenantLockInterface } from '../tenant/tenant_lock_interface.js';
import type { ToolCatalogueReader } from '../tool/tool_service_interface.js';
import type { DiscoveredTool } from '../tool/tool.types.js';
import type { McpDiscoveryInterface, McpEndpointPolicy } from './mcp_discovery_interface.js';
import type { McpAuthBinding, McpServerInput, McpServerPatch } from './mcp_server.types.js';
import type { McpServerRepositoryInterface } from './repositories/mcp_server_repository_interface.js';
import type { McpServerServiceInterface } from './mcp_server_service_interface.js';

export class McpServerService implements McpServerServiceInterface {
  constructor(
    private readonly repository: McpServerRepositoryInterface,
    private readonly credentials: CredentialResolver,
    private readonly tools: ToolCatalogueReader,
    private readonly egress: McpEndpointPolicy,
    private readonly discovery: McpDiscoveryInterface,
    private readonly tenant_lock: TenantLockInterface,
    private readonly transactions: TransactionManagerInterface,
  ) {}

  async registerServer(context: TenantContext, input: McpServerInput) {
    const { connection, catalogue } = await this.discoverCatalogue(context, input);
    return this.storeServer(context, connection, catalogue);
  }

  async listServers(context: TenantContext, page: PageQuery) {
    return Pagination.fromRows(await this.repository.listServers(context.tenant_id, page), page.limit);
  }

  async getServer(context: TenantContext, id: string) {
    const server = await this.repository.findServer(context.tenant_id, id);
    if (!server) {
      throw new NotFoundError();
    }
    return server;
  }

  async listServerTools(context: TenantContext, id: string, page: PageQuery) {
    await this.getServer(context, id);
    return this.tools.listTools(context, { ...page, mcp_server_id: id });
  }

  async updateServer(context: TenantContext, id: string, patch: McpServerPatch) {
    const current = await this.getServer(context, id);
    if (this.isMetadataOnly(patch)) {
      return this.updateMetadata(context, id, current.revision, patch);
    }
    if (patch.status === 'disabled') {
      throw new ValidationError('Disable the server separately from connection changes');
    }
    if (current.status === 'disabled' && patch.status !== 'active') {
      throw new ConflictError('Activate this MCP server to change its connection');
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
      throw new ConflictError('MCP server is disabled');
    }
    return this.reconcileServer(context, id, server.revision, server);
  }

  private async reconcileServer(context: TenantContext, id: string, revision: number, input: McpServerInput) {
    const { connection, catalogue } = await this.discoverCatalogue(context, input);
    const updated = await this.replaceCatalogue(context, id, revision, connection, catalogue);
    if (!updated) {
      throw new ConflictError('MCP server changed during discovery');
    }
    return updated;
  }

  // Discovery ran outside a transaction and can take seconds, so the tenant is checked again with each write.
  @Transactional((service: McpServerService) => service.transactions)
  private async storeServer(context: TenantContext, connection: McpServerInput, catalogue: DiscoveredTool[]) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    return this.repository.createServer(context.tenant_id, connection, catalogue);
  }

  @Transactional((service: McpServerService) => service.transactions)
  private async replaceCatalogue(
    context: TenantContext,
    id: string,
    revision: number,
    connection: McpServerInput,
    catalogue: DiscoveredTool[],
  ) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    return this.repository.replaceCatalogue(context.tenant_id, id, revision, connection, catalogue);
  }

  private isMetadataOnly(patch: McpServerPatch): patch is McpServerPatch & { status?: 'disabled' | undefined } {
    return patch.endpoint_url === undefined && patch.auth === undefined && patch.status !== 'active';
  }

  @Transactional((service: McpServerService) => service.transactions)
  private async updateMetadata(
    context: TenantContext,
    id: string,
    revision: number,
    patch: { name?: string | undefined; status?: 'disabled' | undefined },
  ) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    const updated = await this.repository.updateMetadata(context.tenant_id, id, revision, patch.name, patch.status);
    if (!updated) {
      throw new ConflictError();
    }
    return updated;
  }

  private async discoverCatalogue(context: TenantContext, input: McpServerInput) {
    const endpoint = await this.egress.requireEndpoint(input.endpoint_url);
    const headers = await this.resolveHeaders(context, endpoint.origin, input.auth);
    const catalogue = await this.discovery.discover(endpoint, headers);
    return { connection: { ...input, endpoint_url: endpoint.href }, catalogue };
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
