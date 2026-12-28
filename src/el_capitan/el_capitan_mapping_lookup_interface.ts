import type { TenantMappingAuthority } from '../tenant_mapping/tenant_mapping.types.js';
import type { ElCapitanMappingEntry } from './el_capitan.types.js';

export interface ElCapitanMappingLookup {
  /**
   * Reads every retained mapping in one snapshot. A mapping that cannot be decoded is reported, not dropped.
   * Throws DatabaseUnavailableError when the set is unknown, which never means that it is empty.
   */
  loadMappings(): Promise<ElCapitanMappingEntry[]>;
  /** Reads the current state of one mapping and its local tenant. Starting new remote work needs both to be active. */
  findAuthority(id: string): Promise<TenantMappingAuthority | undefined>;
}
