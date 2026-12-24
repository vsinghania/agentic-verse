import type { Page, PageQuery } from '../lib/pagination.js';
import type { TenantContext, TenantIdentity } from '../tenant/tenant.types.js';
import type { CredentialBinding, CredentialInput, CredentialMetadata, CredentialRotation } from './credential.types.js';

export interface CredentialResolver {
  resolveCredential(context: TenantIdentity, binding: CredentialBinding, origin: string): Promise<Headers>;
}

export interface CredentialServiceInterface {
  createCredential(context: TenantContext, input: CredentialInput): Promise<CredentialMetadata>;
  listCredentials(context: TenantContext, page: PageQuery): Promise<Page<CredentialMetadata>>;
  getCredential(context: TenantContext, id: string): Promise<CredentialMetadata>;
  rotateCredential(context: TenantContext, id: string, input: CredentialRotation): Promise<CredentialMetadata>;
  revokeCredential(context: TenantContext, id: string): Promise<CredentialMetadata>;
}
