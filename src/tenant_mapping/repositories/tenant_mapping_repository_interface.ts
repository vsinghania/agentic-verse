import type { JsonValue } from '../../lib/json.types.js';
import type {
  TargetProduct, TenantMappingAuthority, TenantMappingIdentity, TenantMappingRecord, TenantMappingStatus,
} from '../tenant_mapping.types.js';

export interface StoredNewTenantMapping extends TenantMappingIdentity {
  configuration: JsonValue;
  encrypted_credentials: string;
  encryption_key_id: string;
}

export interface StoredTenantMappingChange {
  status?: TenantMappingStatus;
  configuration?: JsonValue;
  encrypted_credentials?: string;
  encryption_key_id?: string;
}

export interface TenantMappingRepositoryInterface {
  /** Holds a product-wide lock until the active transaction ends, even when the product has no rows. */
  lockProduct(product: TargetProduct): Promise<void>;
  listMappings(product: TargetProduct, limit: number): Promise<TenantMappingRecord[]>;
  /** Counts every retained mapping, including disabled ones. */
  countMappings(product: TargetProduct): Promise<number>;
  findAuthority(product: TargetProduct, id: string): Promise<TenantMappingAuthority | undefined>;
  /** Returns nothing when either tenant already has a mapping for the product. */
  createMapping(mapping: StoredNewTenantMapping): Promise<TenantMappingRecord | undefined>;
  /** Compares and increments the revision. Returns nothing when it moved. */
  updateMapping(
    mapping: Pick<TenantMappingRecord, 'id' | 'target_product' | 'revision'>,
    change: StoredTenantMappingChange,
  ): Promise<TenantMappingRecord | undefined>;
}
