export type TenantKind = 'customer' | 'platform';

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
