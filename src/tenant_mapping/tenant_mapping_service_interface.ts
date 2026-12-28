import type {
  NewTenantMapping, TargetProduct, TenantMappingAuthority, TenantMappingChange, TenantMappingRecord,
} from './tenant_mapping.types.js';

export interface TenantMappingServiceInterface {
  /** Orders every write to one product's mappings. Requires an active transaction. */
  lockProduct(product: TargetProduct): Promise<void>;
  /** Returns every retained mapping, including disabled ones, ordered by ID. */
  listMappings(product: TargetProduct): Promise<TenantMappingRecord[]>;
  /** Reads the current state of one mapping and its local tenant. */
  findAuthority(product: TargetProduct, id: string): Promise<TenantMappingAuthority | undefined>;
  /** Rejects a mapping beyond the retained limit. Requires an active transaction and takes the product lock. */
  createMapping(mapping: NewTenantMapping): Promise<TenantMappingRecord>;
  /** Applies the change only to the revision that was read, and increments it. */
  updateMapping(mapping: TenantMappingRecord, change: TenantMappingChange): Promise<TenantMappingRecord>;
  /** Decrypts credentials that were bound to this mapping and endpoint. */
  openCredentials(mapping: TenantMappingRecord, endpoint: string): unknown;
}
