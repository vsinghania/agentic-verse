import { startBrunoMcp } from '../support/bruno_mcp.js';
import { ReverseCleanup } from '../support/cleanup.js';

const DEFAULT_PORT = 4100;

const cleanup = new ReverseCleanup();
const { origin } = await startBrunoMcp(cleanup, Number(process.env.MCP_FIXTURE_PORT ?? DEFAULT_PORT));
process.stdout.write(`The MCP fixture is ready. MCP_FIXTURE_ORIGIN=${origin}\n`);

// Ctrl+C arrives twice, because npm forwards it. A second signal must not interrupt the cleanup.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => void cleanup.run());
}
