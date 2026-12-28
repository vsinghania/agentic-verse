import type { ElCapitanMappingSettings } from './el_capitan.types.js';

export interface MappingVerifierInterface {
  /**
   * Confirms the exact definitions with the mapping's own API key. Throws MappingUnavailableError on failure.
   * The engine offers no tenant lookup, so the tenant-scoped definition IDs are what tie the key to the mapping.
   */
  verifyMapping(settings: ElCapitanMappingSettings, signal: AbortSignal): Promise<void>;
}
