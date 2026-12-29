import type { Page, PageQuery } from '../lib/pagination.js';
import type { IssuedTenantKey, TenantKey, TenantKeyInput, TenantPatch, TenantRecord } from './tenant.types.js';

/** Operator use cases. The caller has authenticated an operator, so the tenant is a target and not an authority. */
export interface TenantAdministrationInterface {
  listTenants(page: PageQuery): Promise<Page<TenantRecord>>;
  getTenant(tenant_id: string): Promise<TenantRecord>;
  /** Renames, suspends or reactivates. A tenant that is still provisioning cannot be changed. */
  updateTenant(tenant_id: string, patch: TenantPatch): Promise<TenantRecord>;
  /** Works for a suspended tenant, so its keys can be replaced before it is reactivated. */
  issueTenantKey(tenant_id: string, input: TenantKeyInput): Promise<IssuedTenantKey>;
  listTenantKeys(tenant_id: string, page: PageQuery): Promise<Page<TenantKey>>;
  revokeTenantKey(tenant_id: string, key_id: string): Promise<TenantKey>;
}

/** The two local steps of provisioning. Both join the caller's transaction. */
export interface TenantReservation {
  /** Creates a customer tenant that cannot authenticate or admit work yet. */
  reserveTenant(name: string): Promise<string>;
  /** Activates a reserved tenant together with its first key. Fails for a tenant in any other state. */
  activateTenant(tenant_id: string, key_label: string): Promise<IssuedTenantKey>;
}
