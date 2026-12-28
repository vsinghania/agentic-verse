import type { ActiveTenantMapping } from '../tenant_mapping/tenant_mapping.types.js';
import type { ElCapitanMappingEntry } from './el_capitan.types.js';

export interface ElCapitanMappingLookup {
  /**
   * Reads every retained mapping in one snapshot. A mapping that cannot be decoded is reported, not dropped.
   * Throws DatabaseUnavailableError when the set is unknown, which never means that it is empty.
   */
  loadMappings(): Promise<ElCapitanMappingEntry[]>;
  /** Reads current authority for new work. Returns nothing when the mapping or its local tenant is disabled. */
  findActiveMapping(id: string): Promise<ActiveTenantMapping | undefined>;
}
