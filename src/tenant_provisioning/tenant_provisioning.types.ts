import type { ElCapitanConnection } from '../el_capitan/el_capitan.types.js';
import type { TenantMappingStatus } from '../tenant_mapping/tenant_mapping.types.js';
import type { TenantRecord } from '../tenant/tenant.types.js';

/** One operator request. The connection holds an API key and a broker URL, so the whole input is secret. */
export interface TenantProvisioningInput {
  name: string;
  initial_api_key: { label: string };
  el_capitan: ElCapitanConnection;
}

export interface TenantMappingSummary {
  id: string;
  target_product: 'el_capitan';
  target_tenant_id: string;
  status: TenantMappingStatus;
  revision: string;
}

export interface TenantOverview extends TenantRecord {
  /** Null for the platform tenant, an incomplete tenant and a tenant that was never connected. */
  tenant_mapping: TenantMappingSummary | null;
}

export interface TenantProvisioningResult {
  tenant: TenantRecord;
  /** `key` is present only in the result that created it. */
  api_key: { id: string; key?: string };
  tenant_mapping: TenantMappingSummary | null;
}

export interface RequestFingerprint {
  digest: string;
  /** The deployment key that made the digest. Digests of different keys cannot be compared. */
  key_id: string;
}

export interface ProvisioningReservation {
  idempotency_key: string;
  tenant_id: string;
  fingerprint: RequestFingerprint;
  /** Set together with completion. */
  initial_key_id: string | null;
}
