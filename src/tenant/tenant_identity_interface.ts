import type { TenantIdentity } from './tenant.types.js';

export interface TenantIdentityLookup {
  /** Reads current state without a lock. Transactional admission takes the tenant lock separately. */
  findActiveTenant(tenant_id: string): Promise<TenantIdentity | undefined>;
}
