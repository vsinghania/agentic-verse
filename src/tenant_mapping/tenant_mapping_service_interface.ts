import type {
  ActiveTenantMapping, NewTenantMapping, TargetProduct, TenantMappingChange, TenantMappingRecord,
} from './tenant_mapping.types.js';

export interface TenantMappingServiceInterface {
  /** Orders every write to one product's mappings. Requires an active transaction. */
  lockProduct(product: TargetProduct): Promise<void>;
  /** Returns every retained mapping, including disabled ones, ordered by ID. */
  listMappings(product: TargetProduct): Promise<TenantMappingRecord[]>;
  /** Returns nothing when the mapping or its local tenant is disabled. */
  findActiveMapping(product: TargetProduct, id: string): Promise<ActiveTenantMapping | undefined>;
  createMapping(mapping: NewTenantMapping): Promise<TenantMappingRecord>;
  /** Applies the change only to the revision that was read, and increments it. */
  updateMapping(mapping: TenantMappingRecord, change: TenantMappingChange): Promise<TenantMappingRecord>;
  /** Decrypts credentials that were bound to this mapping and endpoint. */
  openCredentials(mapping: TenantMappingRecord, endpoint: string): unknown;
}
