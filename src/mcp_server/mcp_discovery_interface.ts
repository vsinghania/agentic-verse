import type { DiscoveredTool } from '../tool/tool.types.js';

export interface McpDiscoveryInterface {
  discover(endpoint: URL, credentials: Headers): Promise<DiscoveredTool[]>;
}

export interface McpEndpointPolicy {
  /** Reads the current approval on every call and rejects when it cannot be confirmed. */
  requireEndpoint(endpoint: string): Promise<URL>;
}

export interface McpOriginPolicy {
  /** Checks that an origin is admissible, independent of whether it has been approved. */
  requireOrigin(origin: string): void;
}
