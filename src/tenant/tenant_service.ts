import { createHash, randomBytes } from 'node:crypto';

import { Id } from '../lib/id.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { ConflictError, NotFoundError, UnauthenticatedError, ValidationError } from '../lib/app_error.js';
import type { TenantRepositoryInterface } from './repositories/tenant_repository_interface.js';
import type { TenantIdentityLookup } from './tenant_identity_interface.js';
import type { TenantContext, TenantIdentity, TenantKeyInput } from './tenant.types.js';
import type { TenantServiceInterface } from './tenant_service_interface.js';

export class TenantService implements TenantServiceInterface, TenantIdentityLookup {
  constructor(private readonly repository: TenantRepositoryInterface) {}

  async provisionTenant(name: string, kind: TenantContext['kind']) {
    const canonical_name = name.trim();
    if (canonical_name.length === 0 || canonical_name.length > 120) {
      throw new ValidationError();
    }
    const tenant_id = Id.generate();
    const api_key = this.generateKey();
    const key = await this.repository.provisionTenant(
      { id: tenant_id, name: canonical_name, kind },
      { label: 'Initial key', key_digest: this.digestKey(api_key) },
    );
    if (!key) {
      throw new ConflictError('A platform tenant already exists');
    }
    return { tenant_id, key_id: key.id, api_key };
  }

  async authenticate(authorization: string | undefined): Promise<TenantContext> {
    const secret = authorization?.match(/^Bearer (avk_[A-Za-z0-9_-]{43})$/i)?.[1];
    if (!secret) {
      throw new UnauthenticatedError();
    }
    const context = await this.repository.findActiveKey(this.digestKey(secret));
    if (!context) {
      throw new UnauthenticatedError();
    }
    return context;
  }

  findActiveTenant(tenant_id: string): Promise<TenantIdentity | undefined> {
    return this.repository.findActiveTenant(tenant_id);
  }

  async issueKey(context: TenantContext, input: TenantKeyInput) {
    if (input.expires_at && input.expires_at.getTime() <= Date.now()) {
      throw new ValidationError('Key expiration must be in the future');
    }
    const api_key = this.generateKey();
    const key = await this.repository.issueKey(context.tenant_id, {
      label: input.label,
      expires_at: input.expires_at,
      key_digest: this.digestKey(api_key),
    });
    return { ...key, api_key };
  }

  async listKeys(context: TenantContext, page: PageQuery) {
    return Pagination.fromRows(await this.repository.listKeys(context.tenant_id, page), page.limit);
  }

  async revokeKey(context: TenantContext, key_id: string) {
    const revoked = await this.repository.revokeKey(context.tenant_id, key_id);
    if (!revoked) {
      throw new NotFoundError();
    }
    return revoked;
  }

  private generateKey(): string {
    return `avk_${randomBytes(32).toString('base64url')}`;
  }

  private digestKey(api_key: string): string {
    return createHash('sha256').update(api_key).digest('hex');
  }
}
