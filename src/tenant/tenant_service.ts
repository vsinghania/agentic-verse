import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { ServiceError } from '../lib/service_error.js';
import type { TenantRepository } from './repositories/tenant_repository.js';
import { tenant_name } from './types/tenant.types.js';
import type { TenantContext } from './types/tenant.types.js';

export class TenantService {
  constructor(private readonly repository: TenantRepository) {}

  async provisionTenant(name: string, kind: TenantContext['kind']) {
    const validated = tenant_name.safeParse(name);
    if (!validated.success) {
      throw new ServiceError('invalid_input');
    }
    const tenant_id = randomUUID();
    const api_key = this.generateKey();
    const key = await this.repository.provisionTenant(
      { id: tenant_id, name: validated.data, kind },
      { label: 'Initial key', key_digest: this.digestKey(api_key) },
    );
    if (!key) {
      throw new ServiceError('conflict', 'A platform tenant already exists');
    }
    return { tenant_id, key_id: key.id, api_key };
  }

  async authenticate(authorization: string | undefined): Promise<TenantContext> {
    const secret = authorization?.match(/^Bearer (avk_[A-Za-z0-9_-]{43})$/i)?.[1];
    if (!secret) {
      throw new ServiceError('unauthenticated');
    }
    const context = await this.repository.findActiveKey(this.digestKey(secret));
    if (!context) {
      throw new ServiceError('unauthenticated');
    }
    return context;
  }

  async issueKey(context: TenantContext, input: { label: string; expires_at?: Date | undefined }) {
    if (input.expires_at && input.expires_at.getTime() <= Date.now()) {
      throw new ServiceError('invalid_input', 'Key expiration must be in the future');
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
      throw new ServiceError('not_found');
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
