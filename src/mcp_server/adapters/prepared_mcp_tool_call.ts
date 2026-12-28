import { Client } from '@modelcontextprotocol/sdk/client/index.js';

import { JsonData } from '../../lib/json_data.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { PreparedTool } from '../../tool/managed_tool_interface.js';
import type { McpEgressPolicy } from './mcp_egress_policy.js';
import { McpTransport } from './mcp_transport.js';

export interface McpConnection {
  endpoint: URL;
  headers: Headers;
}

export class PreparedMcpToolCall implements PreparedTool {
  constructor(
    readonly binding_hash: string,
    private readonly name: string,
    private readonly args: Record<string, JsonValue>,
    private readonly authorize: () => Promise<McpConnection | undefined>,
    private readonly egress_policy: McpEgressPolicy,
    private readonly timeout_ms: number,
  ) {}

  async invoke(operation_id: string | null, execution_signal: AbortSignal) {
    const signal = AbortSignal.any([execution_signal, AbortSignal.timeout(this.timeout_ms)]);
    const target = await this.confirmAuthorization(execution_signal);
    if (!target) {
      return { status: 'FAILED' as const, output: { error: 'tool_unavailable' }, error: 'tool_unavailable' };
    }
    const { endpoint, headers } = target;
    const client = new Client({ name: 'agenticverse-worker', version: '1.0.0' });
    const connection = new McpTransport(endpoint, this.egress_policy.createDispatcher(), signal, headers);
    let dispatched = false;
    try {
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
      if (!JsonData.isBounded(data, 32 * 1024) || this.containsSecret(data, headers)) {
        return { status: 'UNKNOWN' as const, output: { error: 'unsafe_response' }, error: 'unsafe_response' };
      }
      return { status: 'COMPLETED' as const, output: data };
    } catch {
      execution_signal.throwIfAborted();
      if (dispatched) {
        return { status: 'UNKNOWN' as const, output: { error: 'outcome_unknown' }, error: 'outcome_unknown' };
      }
      return { status: 'FAILED' as const, output: { error: 'connection_failed' }, error: 'connection_failed' };
    } finally {
      await connection.close();
    }
  }

  private async confirmAuthorization(execution_signal: AbortSignal): Promise<McpConnection | undefined> {
    try {
      // The contract, origin approval or credential can change while the durable intent is recorded after preparation.
      return await this.authorize();
    } catch {
      execution_signal.throwIfAborted();
      return undefined;
    }
  }

  private containsSecret(data: JsonValue, headers: Headers): boolean {
    const serialized = JSON.stringify(data);
    for (const value of headers.values()) {
      const secret = value.replace(/^Bearer /, '');
      if (serialized.includes(JSON.stringify(secret).slice(1, -1))) {
        return true;
      }
    }
    return false;
  }
}
