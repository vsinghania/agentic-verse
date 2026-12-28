import { createHash } from 'node:crypto';

import type { CredentialResolver } from '../../credential/credential_service_interface.js';
import { AppError } from '../../lib/app_error.js';
import type { JsonValue } from '../../lib/json.types.js';
import { JsonData } from '../../lib/json_data.js';
import type { TenantIdentity } from '../../tenant/tenant.types.js';
import type { ManagedTool, ManagedToolInterface, PreparedTool } from '../../tool/managed_tool_interface.js';
import type { ExecutableToolLookup } from '../../tool/tool_service_interface.js';
import type { McpServerRecord } from '../mcp_server.types.js';
import type { McpServerLookup } from '../repositories/mcp_server_repository_interface.js';
import { PreparedMcpToolCall } from './prepared_mcp_tool_call.js';
import type { McpConnection } from './prepared_mcp_tool_call.js';
import type { McpEgressPolicy } from './mcp_egress_policy.js';

/** Loads executable tool definitions and prepares calls that are authorized again before dispatch. */
export class McpToolProvider implements ManagedToolInterface {
  constructor(
    private readonly executable_tool_lookup: ExecutableToolLookup,
    private readonly mcp_server_lookup: McpServerLookup,
    private readonly credential_resolver: CredentialResolver,
    private readonly egress_policy: McpEgressPolicy,
    private readonly timeout_ms: number,
  ) {}

  async loadTool(tenant: TenantIdentity, id: string): Promise<ManagedTool | undefined> {
    const tool = await this.executable_tool_lookup.findExecutableTool(tenant, id);
    if (!tool) {
      return undefined;
    }
    const server = await this.mcp_server_lookup.findServer(tenant.tenant_id, tool.mcp_server_id);
    if (!server || server.status !== 'active') {
      return undefined;
    }
    const { input_schema: schema, idempotency_key_supported: keyed } = tool;
    return {
      id,
      name: tool.native_name,
      description: tool.description ?? tool.native_name,
      server_id: tool.mcp_server_id,
      retry_safety: tool.retry_safety,
      schema,
      keyed,
      definition_hash: this.hash([
        tool.mcp_server_id, tool.native_name, schema, tool.retry_safety, keyed, server.endpoint_url, server.auth,
      ]),
    };
  }

  async prepareTool(
    tenant: TenantIdentity,
    subject_id: string | null,
    tool: ManagedTool,
    args: Record<string, JsonValue>,
  ): Promise<PreparedTool | undefined> {
    if (Object.hasOwn(args, 'idempotency_key')) {
      return undefined;
    }
    const authorize = () => this.authorizeConnection(tenant, subject_id, tool);
    if (!await authorize()) {
      return undefined;
    }
    const binding_hash = this.hash([tool.definition_hash, subject_id]);
    return new PreparedMcpToolCall(binding_hash, tool.name, args, authorize, this.egress_policy, this.timeout_ms);
  }

  /** Checks the live contract, origin approval and credential. Preparation and dispatch both require it. */
  private async authorizeConnection(
    tenant: TenantIdentity,
    subject_id: string | null,
    tool: ManagedTool,
  ): Promise<McpConnection | undefined> {
    const server = await this.findAuthorizedServer(tenant, tool);
    if (!server) {
      return undefined;
    }
    const auth = server.auth;
    if (auth.scope === 'subject' && !subject_id) {
      return undefined;
    }
    try {
      const endpoint = await this.egress_policy.requireEndpoint(server.endpoint_url);
      let headers = new Headers();
      if (auth.scope === 'tenant') {
        headers = await this.credential_resolver.resolveCredential(tenant, auth, endpoint.origin);
      } else if (auth.scope === 'subject' && subject_id) {
        headers = await this.credential_resolver.resolveCredential(tenant, {
          scope: 'subject',
          subject_id,
          mechanism: auth.mechanism,
          binding_key: auth.binding_key,
        }, endpoint.origin);
      }
      return { endpoint, headers };
    } catch (error) {
      if (error instanceof AppError) {
        return undefined;
      }
      throw error;
    }
  }

  /** Reads live state and returns the server only while the tool still has the definition and binding it was loaded with. */
  private async findAuthorizedServer(tenant: TenantIdentity, tool: ManagedTool): Promise<McpServerRecord | undefined> {
    const current = await this.loadTool(tenant, tool.id);
    if (current?.definition_hash !== tool.definition_hash) {
      return undefined;
    }
    const server = await this.mcp_server_lookup.findServer(tenant.tenant_id, tool.server_id);
    if (!server || server.status !== 'active' ||
        this.hash([tool.server_id, tool.name, tool.schema, tool.retry_safety, tool.keyed, server.endpoint_url, server.auth])
          !== tool.definition_hash) {
      return undefined;
    }
    return server;
  }

  private hash(value: unknown): string {
    if (!JsonData.isBounded(value, 64 * 1024)) {
      throw new Error('Invalid MCP binding');
    }
    return createHash('sha256').update(JsonData.canonical(value)).digest('hex');
  }
}
