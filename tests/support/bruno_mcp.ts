import type { CleanupScope } from './cleanup.js';
import { mockTool, startMockMcp } from './mock_mcp.js';

/** The MCP server that the Bruno collection expects. Only `write` accepts and requires an idempotency key. */
export async function startBrunoMcp(context: CleanupScope, port = 0) {
  const mcp = await startMockMcp(context, port);
  const keyed_schema = {
    type: 'object',
    properties: { idempotency_key: { type: 'string' } },
    required: ['idempotency_key'],
  };
  mcp.setList(() => ({ tools: [{ ...mockTool('write'), inputSchema: keyed_schema }, mockTool('lookup')] }));
  return mcp;
}
