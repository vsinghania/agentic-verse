import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fetch as undiciFetch } from 'undici';
import type { Agent } from 'undici';

import { logger } from '../../platform/logging/logger.js';

const MAX_RESPONSE_BYTES = 1024 * 1024;

export class McpTransport {
  readonly transport: StreamableHTTPClientTransport;

  constructor(
    private readonly endpoint: URL,
    private readonly dispatcher: Agent,
    private readonly signal: AbortSignal,
    headers: Headers,
  ) {
    this.transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers },
      fetch: this.fetchEndpoint.bind(this),
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 0,
        maxReconnectionDelay: 0,
        reconnectionDelayGrowFactor: 1,
      },
    });
  }

  async close(): Promise<void> {
    if (this.transport.sessionId && !this.signal.aborted) {
      await this.transport.terminateSession().catch(() => undefined);
    }
    try {
      await this.transport.close();
    } catch {
      logger.warn('MCP SDK transport close failed');
    } finally {
      await this.dispatcher.destroy().catch(() => logger.warn('MCP dispatcher close failed'));
    }
  }

  private async fetchEndpoint(
    resource: string | URL,
    init?: RequestInit,
  ): Promise<Response> {
    if (new URL(resource).href !== this.endpoint.href) {
      throw new Error('Unexpected MCP request destination');
    }
    const signal = init?.signal ? AbortSignal.any([init.signal, this.signal]) : this.signal;
    const response = await undiciFetch(this.endpoint, {
      dispatcher: this.dispatcher,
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
}
