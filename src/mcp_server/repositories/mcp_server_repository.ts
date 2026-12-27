import { isDeepStrictEqual } from 'node:util';

import { and, eq, gt, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { Transactional } from '../../lib/decorators/transaction_decorators.js';
import type { ConnectionProviderInterface, TransactionManagerInterface } from '../../platform/transaction/transaction_interface.js';

import type { PageQuery } from '../../lib/pagination.js';
import type { ToolCatalogueWriter } from '../../tool/repositories/tool_repository_interface.js';
import type { DiscoveredTool } from '../../tool/tool.types.js';
import type { McpAuthBinding, McpServerInput, McpServerRecord } from '../mcp_server.types.js';
import { mcp_servers } from './mcp_server.schema.js';
import type { McpServerRepositoryInterface } from './mcp_server_repository_interface.js';

type McpServerRow = typeof mcp_servers.$inferSelect;
type AuthColumns = Pick<McpServerRow,
  'auth_scope' | 'auth_mechanism' | 'credential_id' | 'discovery_subject_id' | 'binding_key'
>;

export class McpServerRepository implements McpServerRepositoryInterface {
  constructor(
    private readonly connections: ConnectionProviderInterface<NodePgDatabase>,
    private readonly transactions: TransactionManagerInterface,
    private readonly tools: ToolCatalogueWriter,
  ) {}

  @Transactional((repository: McpServerRepository) => repository.transactions)
  async createServer(tenant_id: string, input: McpServerInput, catalogue: DiscoveredTool[]) {
    const transaction = this.connections.requireTransaction();
    const [server] = await transaction.insert(mcp_servers).values({
      tenant_id,
      name: input.name,
      endpoint_url: input.endpoint_url,
      ...this.authColumns(input.auth),
    }).returning();
    if (!server) {
      throw new Error('MCP server creation returned no row');
    }
    await this.tools.reconcileCatalogue(tenant_id, server.id, catalogue);
    return this.readServer(server);
  }

  @Transactional((repository: McpServerRepository) => repository.transactions)
  async replaceCatalogue(
    tenant_id: string,
    id: string,
    revision: number,
    input: McpServerInput,
    catalogue: DiscoveredTool[],
  ) {
    const transaction = this.connections.requireTransaction();
    const connection = { endpoint_url: input.endpoint_url, ...this.authColumns(input.auth) };
    const [previous] = await transaction.select({
      endpoint_url: mcp_servers.endpoint_url,
      auth_scope: mcp_servers.auth_scope,
      auth_mechanism: mcp_servers.auth_mechanism,
      credential_id: mcp_servers.credential_id,
      discovery_subject_id: mcp_servers.discovery_subject_id,
      binding_key: mcp_servers.binding_key,
    }).from(mcp_servers).where(and(
      eq(mcp_servers.tenant_id, tenant_id),
      eq(mcp_servers.id, id),
      eq(mcp_servers.revision, revision),
    )).for('no key update');
    if (!previous) {
      return undefined;
    }

    const [server] = await transaction.update(mcp_servers).set({
      name: input.name,
      ...connection,
      status: 'active',
      revision: sql`${mcp_servers.revision} + 1`,
      discovered_at: sql`now()`,
      updated_at: sql`now()`,
    }).where(and(
      eq(mcp_servers.tenant_id, tenant_id),
      eq(mcp_servers.id, id),
    )).returning();
    if (!server) {
      throw new Error('Locked MCP server update returned no row');
    }
    if (!isDeepStrictEqual(previous, connection)) {
      // An attestation covers the remote implementation behind one connection, not only its schema.
      await this.tools.resetIdempotencySupport(tenant_id, id);
    }
    await this.tools.reconcileCatalogue(tenant_id, id, catalogue);
    return this.readServer(server);
  }

  async updateMetadata(
    tenant_id: string,
    id: string,
    revision: number,
    name: string | undefined,
    status: 'disabled' | undefined,
  ) {
    const [server] = await this.connections.getConnection().update(mcp_servers).set({
      name,
      status,
      revision: sql`${mcp_servers.revision} + 1`,
      updated_at: sql`now()`,
    }).where(and(
      eq(mcp_servers.tenant_id, tenant_id),
      eq(mcp_servers.id, id),
      eq(mcp_servers.revision, revision),
    )).returning();
    return server && this.readServer(server);
  }

  async listServers(tenant_id: string, page: PageQuery) {
    const rows = await this.connections.getConnection().select().from(mcp_servers).where(and(
      eq(mcp_servers.tenant_id, tenant_id),
      page.after ? gt(mcp_servers.id, page.after) : undefined,
    )).orderBy(mcp_servers.id).limit(page.limit + 1);
    return rows.map((row) => this.readServer(row));
  }

  async findServer(tenant_id: string, id: string) {
    const [row] = await this.connections.getConnection().select().from(mcp_servers).where(and(
      eq(mcp_servers.tenant_id, tenant_id), eq(mcp_servers.id, id),
    ));
    return row && this.readServer(row);
  }

  private readServer(row: McpServerRow): McpServerRecord {
    const { auth_scope, auth_mechanism, credential_id, discovery_subject_id, binding_key, ...server } = row;
    if (auth_scope === 'none') {
      return { ...server, auth: { scope: 'none' } satisfies McpAuthBinding };
    }
    if (auth_scope === 'tenant' && auth_mechanism && credential_id) {
      return { ...server, auth: { scope: 'tenant', mechanism: auth_mechanism, credential_id } satisfies McpAuthBinding };
    }
    if (auth_scope === 'subject' && auth_mechanism && discovery_subject_id && binding_key) {
      return { ...server, auth: {
        scope: 'subject', mechanism: auth_mechanism, discovery_subject_id, binding_key,
      } satisfies McpAuthBinding };
    }
    throw new Error('Invalid stored MCP authentication binding');
  }

  private authColumns(auth: McpAuthBinding): AuthColumns {
    return {
      auth_scope: auth.scope,
      auth_mechanism: auth.scope === 'none' ? null : auth.mechanism,
      credential_id: auth.scope === 'tenant' ? auth.credential_id : null,
      discovery_subject_id: auth.scope === 'subject' ? auth.discovery_subject_id : null,
      binding_key: auth.scope === 'subject' ? auth.binding_key : null,
    };
  }
}
