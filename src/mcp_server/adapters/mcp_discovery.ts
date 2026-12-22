import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { fetch as undiciFetch } from 'undici';

import { ServiceError } from '../../lib/service_error.js';
import type { McpEgressPolicy } from '../../platform/security/mcp_egress_policy.js';
import type { DiscoveredTool } from '../../tool/tool.types.js';

const MAX_PARALLEL_DISCOVERIES = 8;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_CATALOGUE_BYTES = 2 * 1024 * 1024;
const MAX_SCHEMA_BYTES = 32 * 1024;
const MAX_TOOLS = 256;
const MAX_PAGES = 16;

type DiscoveryPage = Awaited<ReturnType<Client['listTools']>>;

export class McpDiscovery {
  private active_discoveries = 0;

  constructor(private readonly egress: McpEgressPolicy, private readonly timeout_ms: number) {}

  async discover(endpoint: URL, credentials: Headers): Promise<DiscoveredTool[]> {
    if (this.active_discoveries >= MAX_PARALLEL_DISCOVERIES) {
      throw new ServiceError('upstream_unavailable', 'MCP discovery is busy');
    }
    this.egress.requireEndpoint(endpoint.href);
    this.active_discoveries++;
    try {
      return await this.readCatalogue(endpoint, credentials);
    } finally {
      this.active_discoveries--;
    }
  }

  private async readCatalogue(endpoint: URL, credentials: Headers): Promise<DiscoveredTool[]> {
    const client = new Client({ name: 'agenticverse-discovery', version: '1.0.0' });
    const dispatcher = this.egress.createDispatcher();
    const signal = AbortSignal.timeout(this.timeout_ms);
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: credentials },
      fetch: async (resource, init) => this.fetchEndpoint(endpoint, dispatcher, signal, resource, init),
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 0,
        maxReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });

    try {
      await client.connect(transport, { signal, timeout: this.timeout_ms });
      return await this.listCatalogue(client, signal, this.readCredentialSecret(credentials));
    } catch (cause) {
      const code = signal.aborted ? 'upstream_unavailable' : 'upstream_failure';
      throw new ServiceError(code, undefined, { cause });
    } finally {
      try {
        if (transport.sessionId && !signal.aborted) {
          await transport.terminateSession().catch(() => undefined);
        }
      } finally {
        try {
          await transport.close();
        } finally {
          await dispatcher.destroy();
        }
      }
    }
  }

  private async fetchEndpoint(
    endpoint: URL,
    dispatcher: ReturnType<McpEgressPolicy['createDispatcher']>,
    discovery_signal: AbortSignal,
    resource: string | URL,
    init?: RequestInit,
  ): Promise<Response> {
    if (new URL(resource).href !== endpoint.href) {
      throw new Error('Unexpected MCP request destination');
    }
    const signal = init?.signal ? AbortSignal.any([init.signal, discovery_signal]) : discovery_signal;
    const response = await undiciFetch(endpoint, {
      dispatcher,
      signal,
      redirect: 'error',
      headers: [...new Headers(init?.headers)],
      ...(init?.method === undefined ? {} : { method: init.method }),
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
    });
    const body = response.body === null ? null : this.boundResponse(response.body.getReader());
    return new Response(body ?? null, {
      status: response.status,
      statusText: response.statusText,
      headers: [...response.headers],
    });
  }

  private boundResponse(reader: ReadableStreamDefaultReader<ArrayBufferView | undefined>) {
    let byte_count = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { value, done } = await reader.read();
        if (done || !value) {
          controller.close();
          return;
        }
        byte_count += value.byteLength;
        if (byte_count > MAX_RESPONSE_BYTES) {
          controller.error(new Error('MCP response exceeds the byte limit'));
          await reader.cancel();
          return;
        }
        controller.enqueue(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      },
      async cancel() {
        await reader.cancel();
      },
    });
  }

  private async listCatalogue(
    client: Client,
    signal: AbortSignal,
    secret: string | undefined,
  ): Promise<DiscoveredTool[]> {
    const catalogue: DiscoveredTool[] = [];
    const names = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let total_bytes = 0;
    for (let page_index = 0; page_index < MAX_PAGES; page_index++) {
      // Discovery keeps remote schemas as data. The SDK's listTools convenience method compiles output schemas.
      const page: DiscoveryPage = await client.request(
        { method: 'tools/list', params: cursor === undefined ? {} : { cursor } },
        ListToolsResultSchema,
        { signal, timeout: this.timeout_ms },
      );
      for (const tool of page.tools) {
        const entry = this.readTool(tool, secret);
        total_bytes += Buffer.byteLength(JSON.stringify(entry));
        if (names.has(entry.native_name) || catalogue.length >= MAX_TOOLS || total_bytes > MAX_CATALOGUE_BYTES) {
          throw new Error('Invalid MCP catalogue size or duplicate tool name');
        }
        names.add(entry.native_name);
        catalogue.push(entry);
      }

      cursor = page.nextCursor;
      if (cursor === undefined) {
        return catalogue;
      }
      if (cursor.length === 0 || cursor.length > 512 || cursors.has(cursor)) {
        throw new Error('Invalid MCP catalogue cursor');
      }
      cursors.add(cursor);
    }
    throw new Error('MCP catalogue exceeds the page limit');
  }

  private readTool(tool: DiscoveryPage['tools'][number], secret: string | undefined): DiscoveredTool {
    const description = tool.description ?? null;
    const output_schema = tool.outputSchema ?? null;
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(tool.name) || (description !== null && description.length > 4096) ||
        Buffer.byteLength(JSON.stringify(tool.inputSchema)) > MAX_SCHEMA_BYTES ||
        Buffer.byteLength(JSON.stringify(output_schema)) > MAX_SCHEMA_BYTES) {
      throw new Error('Invalid MCP tool definition');
    }
    const entry = { native_name: tool.name, description, input_schema: tool.inputSchema, output_schema };
    this.validateToolData(entry, secret);
    return entry;
  }
  private readCredentialSecret(credentials: Headers): string | undefined {
    const bearer = credentials.get('authorization');
    if (bearer?.startsWith('Bearer ')) {
      return bearer.slice('Bearer '.length);
    }
    return credentials.get('x-api-key') ?? credentials.get('api-key') ?? undefined;
  }

  private validateToolData(tool: DiscoveredTool, secret: string | undefined): void {
    const values: unknown[] = [tool];
    while (values.length > 0) {
      const value = values.pop();
      if (typeof value === 'string') {
        this.validateToolText(value, secret);
      } else if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value)) {
          this.validateToolText(key, secret);
          values.push(child);
        }
      }
    }
  }

  private validateToolText(value: string, secret: string | undefined): void {
    if (value.includes('\0') || Buffer.from(value).toString('utf8') !== value) {
      throw new Error('MCP tool text cannot be stored');
    }
    if (secret && (value === secret || value === `Bearer ${secret}` ||
        (secret.length >= 16 && value.includes(secret)))) {
      throw new Error('MCP tool data contains its connection credential');
    }
  }
}
