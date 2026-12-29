import { Transactional } from '../lib/decorators/transaction_decorators.js';
import { Id } from '../lib/id.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from '../lib/app_error.js';
import type { CredentialCipher } from './credential_cipher.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { SubjectServiceInterface } from '../subject/subject_service_interface.js';
import type { TenantContext, TenantIdentity } from '../tenant/tenant.types.js';
import type { TenantLockInterface } from '../tenant/tenant_lock_interface.js';
import type { CredentialRepositoryInterface } from './repositories/credential_repository_interface.js';
import type { CredentialBinding, CredentialInput, CredentialRotation } from './credential.types.js';
import type { CredentialResolver, CredentialServiceInterface } from './credential_service_interface.js';

interface CredentialIdentity {
  id: string;
  tenant_id: string;
  subject_id: string | null;
  binding_key: string;
  mechanism: CredentialInput['mechanism'];
  allowed_origin: string;
  header_name: string | null;
}

export class CredentialService implements CredentialServiceInterface, CredentialResolver {
  constructor(
    private readonly repository: CredentialRepositoryInterface,
    private readonly subjects: SubjectServiceInterface,
    private readonly cipher: CredentialCipher | undefined,
    private readonly tenant_lock: TenantLockInterface,
    private readonly transactions: TransactionManagerInterface,
  ) {}

  @Transactional((service: CredentialService) => service.transactions)
  async createCredential(context: TenantContext, input: CredentialInput) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    const cipher = this.requireCipher();
    this.validateExpiration(input.expires_at);
    const subject = input.subject_external_ref === undefined
      ? undefined
      : await this.subjects.resolveSubject(context, input.subject_external_ref);
    const identity = {
      id: Id.generate(),
      tenant_id: context.tenant_id,
      subject_id: subject?.id ?? null,
      binding_key: input.binding_key,
      mechanism: input.mechanism,
      allowed_origin: input.allowed_origin,
      header_name: input.mechanism === 'api_key' ? input.header_name : null,
    };
    const created = await this.repository.createCredential({
      ...identity,
      ...cipher.encrypt(input.secret, this.authenticatedIdentity(identity)),
      expires_at: input.expires_at,
    });
    if (!created) {
      throw new ConflictError('Credential binding already exists');
    }
    return created;
  }

  async listCredentials(context: TenantContext, page: PageQuery) {
    return Pagination.fromRows(await this.repository.listCredentials(context.tenant_id, page), page.limit);
  }

  async getCredential(context: TenantContext, id: string) {
    const credential = await this.repository.findMetadata(context.tenant_id, id);
    if (!credential) {
      throw new NotFoundError();
    }
    return credential;
  }

  @Transactional((service: CredentialService) => service.transactions)
  async rotateCredential(context: TenantContext, id: string, input: CredentialRotation) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    const credential = await this.getCredential(context, id);
    this.validateExpiration(input.expires_at);
    const identity = { ...credential, tenant_id: context.tenant_id };
    const rotated = await this.repository.rotateCredential(context.tenant_id, id, {
      ...this.requireCipher().encrypt(input.secret, this.authenticatedIdentity(identity)),
      expires_at: input.expires_at,
    });
    if (!rotated) {
      throw new ConflictError('Credential has been revoked');
    }
    return rotated;
  }

  @Transactional((service: CredentialService) => service.transactions)
  async revokeCredential(context: TenantContext, id: string) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    const revoked = await this.repository.revokeCredential(context.tenant_id, id);
    if (!revoked) {
      throw new NotFoundError();
    }
    return revoked;
  }

  async resolveCredential(context: TenantIdentity, binding: CredentialBinding, origin: string): Promise<Headers> {
    if (binding.scope === 'subject') {
      await this.subjects.requireActiveSubject(context, binding.subject_id);
    }
    const credential = await this.repository.findActiveBinding(context.tenant_id, binding, origin);
    if (!credential) {
      throw new ValidationError('No active credential matches this connection binding');
    }
    const secret = this.requireCipher().decrypt(
      credential.encrypted_secret,
      credential.encryption_key_id,
      this.authenticatedIdentity(credential),
    );
    const headers = new Headers();
    if (credential.mechanism === 'bearer') {
      headers.set('Authorization', `Bearer ${secret}`);
    } else if (credential.header_name) {
      headers.set(credential.header_name, secret);
    }
    return headers;
  }

  private requireCipher(): CredentialCipher {
    if (!this.cipher) {
      throw new ServiceUnavailableError('Credential encryption is not configured');
    }
    return this.cipher;
  }

  private validateExpiration(expires_at: Date | null | undefined): void {
    if (expires_at && expires_at.getTime() <= Date.now()) {
      throw new ValidationError('Credential expiration must be in the future');
    }
  }

  private authenticatedIdentity(credential: CredentialIdentity): string {
    return JSON.stringify([
      'agenticverse-credential-v1',
      credential.id,
      credential.tenant_id,
      credential.subject_id,
      credential.binding_key,
      credential.mechanism,
      credential.allowed_origin,
      credential.header_name,
    ]);
  }
}
