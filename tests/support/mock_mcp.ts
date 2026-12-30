import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';

import type { CleanupScope } from './cleanup.js';

export function mockTool(name: string, description = name) {
  return { name, description, inputSchema: { type: 'object', properties: { input: { type: 'string' } } } };
}

interface MockListRequest {
  cursor: string | undefined;
  headers: NodeJS.Dict<string | string[]>;
  response: ServerResponse;
}

type MockPage = { tools: unknown[]; nextCursor?: string };

export async function startMockMcp(context: CleanupScope, port = 0) {
  let list: (request: MockListRequest) => MockPage | null | Promise<MockPage | null> = () => ({ tools: [mockTool('one')] });
  let call: (args: Record<string, unknown>, headers: NodeJS.Dict<string | string[]>) => unknown = () => ({
    content: [{ type: 'text', text: 'ok' }],
  });
  let requests = 0;
  let stream_lists = false;
  const server = createServer(async (request, response) => {
    requests++;
    try {
      if (request.method !== 'POST' || request.url !== '/mcp') {
        response.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(chunk);
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (message.method === 'notifications/initialized') {
        response.writeHead(202).end();
        return;
      }
      let result;
      if (message.method === 'initialize') {
        result = {
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'local-discovery-fixture', version: '1' },
        };
      } else if (message.method === 'tools/call') {
        result = await call(message.params.arguments, request.headers);
      } else if (message.method === 'tools/list') {
        result = await list({ cursor: message.params?.cursor, headers: request.headers, response });
      } else {
        response.writeHead(400).end();
        return;
      }
      if (result) {
        const payload = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
        if (stream_lists && message.method === 'tools/list') {
          response.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${payload}\n\n`);
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' }).end(payload);
      }
    } catch {
      response.writeHead(500).end();
    }
  });
  context.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    endpoint: `${origin}/mcp`,
    get requests() { return requests; },
    useStreamedLists() { stream_lists = true; },
    setCall(handler: typeof call) { call = handler; },
    setList(handler: typeof list) { list = handler; },
  };
}
