import type { PageQuery } from '../../lib/pagination.js';
import type {
  TenantContext, TenantIdentity, TenantKey, TenantKeyInput, TenantKind, TenantRecord, TenantStatus,
} from '../tenant.types.js';

export interface NewTenant {
  id: string;
  name: string;
  kind: TenantKind;
}

export interface NewKey extends TenantKeyInput {
  key_digest: string;
}

export interface TenantRepositoryInterface {
  provisionTenant(tenant: NewTenant, key: NewKey): Promise<TenantKey | null>;
  /** Creates the tenant in the provisioning state, without a key. */
  reserveTenant(tenant: NewTenant): Promise<void>;
  /** Activates only a provisioning tenant. Returns false for any other. */
  activateTenant(tenant_id: string): Promise<boolean>;
  findTenant(tenant_id: string): Promise<TenantRecord | undefined>;
  listTenants(page: PageQuery): Promise<TenantRecord[]>;
  /** Locks the tenant row. Requires an active transaction. */
  lockTenant(tenant_id: string): Promise<TenantRecord | undefined>;
  updateTenant(tenant_id: string, change: Pick<TenantRecord, 'name' | 'status'>): Promise<TenantRecord | undefined>;
  findActiveTenant(tenant_id: string): Promise<TenantIdentity | undefined>;
  /** Finds a usable key in any tenant status. The caller decides what the status allows. */
  findActiveKey(key_digest: string): Promise<{ context: TenantContext; status: TenantStatus } | undefined>;
  listKeys(tenant_id: string, page: PageQuery): Promise<TenantKey[]>;
  issueKey(tenant_id: string, key: NewKey): Promise<TenantKey>;
  revokeKey(tenant_id: string, key_id: string): Promise<TenantKey | undefined>;
}
