import type { Page, PageQuery } from '../lib/pagination.js';
import type { IssuedTenantKey, ProvisionedTenant, TenantContext, TenantKey, TenantKeyInput, TenantKind } from './tenant.types.js';

export interface TenantAuthentication {
  authenticate(authorization: string | undefined): Promise<TenantContext>;
}

export interface TenantServiceInterface extends TenantAuthentication {
  provisionTenant(name: string, kind: TenantKind): Promise<ProvisionedTenant>;
  issueKey(context: TenantContext, input: TenantKeyInput): Promise<IssuedTenantKey>;
  listKeys(context: TenantContext, page: PageQuery): Promise<Page<TenantKey>>;
  revokeKey(context: TenantContext, key_id: string): Promise<TenantKey>;
}
