import type { TenantIdentity } from './tenant.types.js';

export interface TenantIdentityLookup {
  findActiveTenant(tenant_id: string): Promise<TenantIdentity | undefined>;
}
