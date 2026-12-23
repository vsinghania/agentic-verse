import type { PageQuery } from '../../lib/pagination.js';
import type { CredentialBinding, CredentialMetadata } from '../credential.types.js';

interface EncryptedSecret {
  encryption_key_id: string;
  encrypted_secret: string;
}

export interface EncryptedRotation extends EncryptedSecret {
  expires_at?: Date | null | undefined;
}

export interface NewCredential extends EncryptedRotation, Pick<CredentialMetadata,
  'id' | 'subject_id' | 'binding_key' | 'mechanism' | 'header_name' | 'allowed_origin'
> {
  tenant_id: string;
}

export interface StoredCredential extends CredentialMetadata, EncryptedSecret {
  tenant_id: string;
}

export interface CredentialRepositoryInterface {
  createCredential(input: NewCredential): Promise<CredentialMetadata | null>;
  listCredentials(tenant_id: string, page: PageQuery): Promise<CredentialMetadata[]>;
  findMetadata(tenant_id: string, id: string): Promise<CredentialMetadata | undefined>;
  rotateCredential(tenant_id: string, id: string, input: EncryptedRotation): Promise<CredentialMetadata | undefined>;
  revokeCredential(tenant_id: string, id: string): Promise<CredentialMetadata | undefined>;
  findActiveBinding(tenant_id: string, binding: CredentialBinding, allowed_origin: string): Promise<StoredCredential | undefined>;
}
