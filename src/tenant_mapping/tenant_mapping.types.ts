import type { JsonValue } from '../lib/json.types.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';

export const TARGET_PRODUCTS = ['el_capitan'] as const;
export type TargetProduct = typeof TARGET_PRODUCTS[number];

export type TenantMappingStatus = 'active' | 'disabled';

/** Fixed when the mapping is created. Runs, remote tasks and encrypted credentials all depend on it. */
export interface TenantMappingIdentity {
  id: string;
  tenant_id: string;
  target_product: TargetProduct;
  target_tenant_id: string;
}

export interface TenantMappingRecord extends TenantMappingIdentity {
  status: TenantMappingStatus;
  /** False until the local customer tenant is provisioned. Suspending it later changes nothing here. */
  tenant_ready: boolean;
  /** Decoded by the capability that owns the target product. */
  configuration: unknown;
  encrypted_credentials: string;
  encryption_key_id: string;
  revision: bigint;
  created_at: Date;
  updated_at: Date;
}

export interface NewTenantMapping extends TenantMappingIdentity {
  endpoint: string;
  configuration: JsonValue;
  credentials: JsonValue;
}

export interface TenantMappingChange {
  status?: TenantMappingStatus;
  configuration?: JsonValue;
  credentials?: { endpoint: string; value: JsonValue };
}

/**
 * What one mapping allows now. Suspending the tenant is not part of it: that stops admission, while work the tenant
 * already had accepted still needs its mapping.
 */
export interface TenantMappingAuthority {
  /** Whether the mapping itself is enabled. */
  mapping_active: boolean;
  /** Absent until the local tenant is provisioned, and for a tenant that is not a customer. */
  tenant: TenantIdentity | undefined;
  revision: bigint;
}
