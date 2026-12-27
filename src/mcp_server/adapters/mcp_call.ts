import { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { AppError } from '../../lib/app_error.js';
import { JsonData } from '../../lib/json_data.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { PreparedTool } from '../../tool/managed_tool_interface.js';
import type { McpEgressPolicy } from './mcp_egress_policy.js';
import { McpTransport } from './mcp_transport.js';

export class McpCall implements PreparedTool {
  constructor(
    readonly binding_hash: string,
    private readonly endpoint: URL,
    private readonly headers: Headers,
    private readonly name: string,
    private readonly args: Record<string, JsonValue>,
    private readonly egress: McpEgressPolicy,
    private readonly timeout_ms: number,
  ) {}

  async invoke(operation_id: string | null, execution_signal: AbortSignal) {
    const signal = AbortSignal.any([execution_signal, AbortSignal.timeout(this.timeout_ms)]);
    const client = new Client({ name: 'agenticverse-worker', version: '1.0.0' });
    const connection = new McpTransport(this.endpoint, this.egress.createDispatcher(), signal, this.headers);
    let dispatched = false;
    try {
      // Approval can be revoked between preparation and the durable intent that precedes this call.
      await this.egress.requireEndpoint(this.endpoint.href);
      await client.connect(connection.transport, { signal, timeout: this.timeout_ms });
      signal.throwIfAborted();
      const args = operation_id ? { ...this.args, idempotency_key: operation_id } : this.args;
      dispatched = true;
      const result = await client.callTool({ name: this.name, arguments: args }, undefined, {
        signal,
        timeout: this.timeout_ms,
      });
      if (result.isError) {
        return { status: 'FAILED' as const, output: { error: 'tool_failed' }, error: 'tool_failed' };
      }
      const data = result.structuredContent ?? result.content;
      if (!JsonData.isBounded(data, 32 * 1024) || this.containsSecret(data)) {
        return { status: 'UNKNOWN' as const, output: { error: 'unsafe_response' }, error: 'unsafe_response' };
      }
      return { status: 'COMPLETED' as const, output: data };
    } catch (cause) {
      execution_signal.throwIfAborted();
      if (dispatched) {
        return { status: 'UNKNOWN' as const, output: { error: 'outcome_unknown' }, error: 'outcome_unknown' };
      }
      const error = cause instanceof AppError ? 'tool_unavailable' : 'connection_failed';
      return { status: 'FAILED' as const, output: { error }, error };
    } finally {
      await connection.close();
    }
  }

  private containsSecret(data: JsonValue): boolean {
    const serialized = JSON.stringify(data);
    for (const value of this.headers.values()) {
      const secret = value.replace(/^Bearer /, '');
      if (serialized.includes(JSON.stringify(secret).slice(1, -1))) {
        return true;
      }
    }
    return false;
  }
}
