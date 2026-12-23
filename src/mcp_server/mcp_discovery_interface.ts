import type { DiscoveredTool } from '../tool/tool.types.js';

export interface McpDiscoveryInterface {
  discover(endpoint: URL, credentials: Headers): Promise<DiscoveredTool[]>;
}

export interface McpEndpointPolicy {
  requireEndpoint(endpoint: string): URL;
}
