import { createHash } from 'node:crypto';

import { Ajv } from 'ajv';

import type { CredentialResolver } from '../../credential/credential_service_interface.js';
import { AppError } from '../../lib/app_error.js';
import type { JsonValue } from '../../lib/json.types.js';
import { JsonData } from '../../lib/json_data.js';
import type { TenantIdentity } from '../../tenant/tenant.types.js';
import type { ManagedTool, ManagedToolInterface, PreparedTool } from '../../tool/managed_tool_interface.js';
import type { ToolRepositoryInterface } from '../../tool/repositories/tool_repository_interface.js';
import type { McpServerRepositoryInterface } from '../repositories/mcp_server_repository_interface.js';
import { McpCall } from './mcp_call.js';
import type { McpEgressPolicy } from './mcp_egress_policy.js';

export class ManagedMcp implements ManagedToolInterface {
  constructor(
    private readonly tools: ToolRepositoryInterface,
    private readonly servers: McpServerRepositoryInterface,
    private readonly credentials: CredentialResolver,
    private readonly egress: McpEgressPolicy,
    private readonly timeout_ms: number,
    private readonly keyed_ids: readonly string[],
  ) {}

  async loadTool(tenant: TenantIdentity, id: string): Promise<ManagedTool | undefined> {
    const tool = await this.tools.findTool(tenant.tenant_id, id);
    if (!tool?.mcp_server_id || !tool.enabled || !tool.available || tool.server_status !== 'active') {
      return undefined;
    }
    const server = await this.servers.findServer(tenant.tenant_id, tool.mcp_server_id);
    if (!server || server.status !== 'active') {
      return undefined;
    }
    const schema = tool.input_schema;
    const keyed = this.keyed_ids.includes(id);
    if (!JsonData.isBounded(schema, 32 * 1024, 12) || schema.type !== 'object' ||
        !this.supportsSchema(schema, keyed)) {
      return undefined;
    }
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
    const current = await this.loadTool(tenant, tool.id);
    if (!current || current.definition_hash !== tool.definition_hash || Object.hasOwn(args, 'idempotency_key')) {
      return undefined;
    }
    const server = await this.servers.findServer(tenant.tenant_id, tool.server_id);
    if (!server || server.status !== 'active' ||
        this.hash([tool.server_id, tool.name, tool.schema, tool.retry_safety, tool.keyed, server.endpoint_url, server.auth])
          !== tool.definition_hash) {
      return undefined;
    }
    const auth = server.auth;
    if (auth.scope === 'subject' && !subject_id) {
      return undefined;
    }
    try {
      const endpoint = this.egress.requireEndpoint(server.endpoint_url);
      let headers = new Headers();
      if (auth.scope === 'tenant') {
        headers = await this.credentials.resolveCredential(tenant, auth, endpoint.origin);
      } else if (auth.scope === 'subject' && subject_id) {
        headers = await this.credentials.resolveCredential(tenant, {
          scope: 'subject',
          subject_id,
          mechanism: auth.mechanism,
          binding_key: auth.binding_key,
        }, endpoint.origin);
      }
      const binding_hash = this.hash([tool.definition_hash, subject_id]);
      return new McpCall(binding_hash, endpoint, headers, tool.name, args, this.egress, this.timeout_ms);
    } catch (error) {
      if (error instanceof AppError) {
        return undefined;
      }
      throw error;
    }
  }

  private supportsSchema(schema: Record<string, unknown>, keyed: boolean): boolean {
    // Remote schemas must not introduce unbounded regular expressions or recursive validators.
    if (/"(?:pattern|patternProperties|\$ref|\$dynamicRef|\$recursiveRef)"\s*:/.test(JSON.stringify(schema))) {
      return false;
    }
    const properties = schema.properties;
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
      return false;
    }
    if (keyed) {
      const key = Object.getOwnPropertyDescriptor(properties, 'idempotency_key')?.value;
      if (Object.hasOwn(properties, 'retry_of') || key?.type !== 'string' || !Array.isArray(schema.required) || !schema.required.includes('idempotency_key')) {
        return false;
      }
    }
    try {
      // Ajv retains compiled schemas by object identity, even after removeSchema. Every load decodes a new
      // object and this adapter lives as long as the worker, so the validator must not outlive the check.
      const validator = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false });
      validator.compile(schema);
      return true;
    } catch {
      return false;
    }
  }

  private hash(value: unknown): string {
    if (!JsonData.isBounded(value, 64 * 1024)) {
      throw new Error('Invalid MCP binding');
    }
    return createHash('sha256').update(JsonData.canonical(value)).digest('hex');
  }
}
