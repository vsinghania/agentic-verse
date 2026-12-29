export type TenantKind = 'customer' | 'platform';

/**
 * A provisioning tenant has no key and admits nothing. A suspended one admits nothing new, and its accepted work
 * settles.
 */
export type TenantStatus = 'provisioning' | 'active' | 'suspended';

export interface TenantIdentity {
  tenant_id: string;
  kind: TenantKind;
}

export interface TenantContext extends TenantIdentity {
  key_id: string;
}

export interface TenantKeyInput {
  label: string;
  expires_at?: Date | undefined;
}

export interface TenantKey {
  label: string;
  id: string;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}

export interface IssuedTenantKey extends TenantKey {
  api_key: string;
}

export interface ProvisionedTenant {
  tenant_id: string;
  key_id: string;
  api_key: string;
}

export interface TenantRecord {
  id: string;
  name: string;
  kind: TenantKind;
  status: TenantStatus;
  created_at: Date;
  updated_at: Date;
}

export interface TenantPatch {
  name?: string | undefined;
  status?: Exclude<TenantStatus, 'provisioning'> | undefined;
}
