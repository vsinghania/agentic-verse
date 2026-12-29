import type { Page, PageQuery } from '../lib/pagination.js';
import type { TenantPatch } from '../tenant/tenant.types.js';
import type { TenantOverview, TenantProvisioningInput, TenantProvisioningResult } from './tenant_provisioning.types.js';

export interface TenantProvisioningServiceInterface {
  /**
   * Creates a customer tenant with its first key and its El Capitan mapping. The idempotency key identifies the
   * operation: repeating the same request resumes it, or returns the finished tenant without the key.
   */
  provisionTenant(
    input: TenantProvisioningInput,
    idempotency_key: string,
    signal: AbortSignal,
  ): Promise<{ result: TenantProvisioningResult; created: boolean }>;
  listTenants(page: PageQuery): Promise<Page<TenantOverview>>;
  getTenant(tenant_id: string): Promise<TenantOverview>;
  updateTenant(tenant_id: string, patch: TenantPatch): Promise<TenantOverview>;
}
