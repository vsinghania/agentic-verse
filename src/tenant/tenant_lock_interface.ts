import type { TenantStatus } from './tenant.types.js';

/** Holds the tenant row until the active transaction ends, so a status change waits for it and is seen after it. */
export interface TenantLockInterface {
  /** For new work and for changes. Throws TenantSuspendedError unless the tenant is active. */
  acquireActive(tenant_id: string): Promise<void>;
  /** For work that may already be accepted. The caller decides what the returned status allows. */
  acquire(tenant_id: string): Promise<TenantStatus>;
}
