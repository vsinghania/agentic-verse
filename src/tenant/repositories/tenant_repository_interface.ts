import type { PageQuery } from '../../lib/pagination.js';
import type { TenantContext, TenantIdentity, TenantKey, TenantKeyInput, TenantKind } from '../tenant.types.js';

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
  findActiveTenant(tenant_id: string): Promise<TenantIdentity | undefined>;
  findActiveKey(key_digest: string): Promise<TenantContext | undefined>;
  listKeys(tenant_id: string, page: PageQuery): Promise<TenantKey[]>;
  issueKey(tenant_id: string, key: NewKey): Promise<TenantKey>;
  revokeKey(tenant_id: string, key_id: string): Promise<TenantKey | undefined>;
}
