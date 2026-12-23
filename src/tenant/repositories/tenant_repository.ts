import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { PageQuery } from '../../lib/pagination.js';
import { PostgresError } from '../../platform/database/postgres_error.js';
import { tenant_api_keys } from './tenant_api_key.schema.js';
import { tenants } from './tenant.schema.js';
import type { TenantRepositoryInterface, NewKey, NewTenant } from './tenant_repository_interface.js';

const key_metadata = {
  id: tenant_api_keys.id,
  label: tenant_api_keys.label,
  expires_at: tenant_api_keys.expires_at,
  revoked_at: tenant_api_keys.revoked_at,
  created_at: tenant_api_keys.created_at,
};

export class TenantRepository implements TenantRepositoryInterface {
  constructor(private readonly db: NodePgDatabase) {}

  async provisionTenant(tenant: NewTenant, key: NewKey) {
    try {
      return await this.db.transaction(async (transaction) => {
        await transaction.insert(tenants).values(tenant);
        const [created] = await transaction.insert(tenant_api_keys)
          .values({ ...key, tenant_id: tenant.id }).returning(key_metadata);
        if (!created) {
          throw new Error('Tenant provisioning returned no key');
        }
        return created;
      });
    } catch (error) {
      if (PostgresError.isConstraint(error, '23505', 'tenants_one_platform')) {
        return null;
      }
      throw error;
    }
  }

  async findActiveKey(key_digest: string) {
    const [context] = await this.db.select({
      tenant_id: tenants.id,
      key_id: tenant_api_keys.id,
      kind: tenants.kind,
    }).from(tenant_api_keys).innerJoin(tenants, eq(tenants.id, tenant_api_keys.tenant_id))
      .where(and(
        eq(tenant_api_keys.key_digest, key_digest),
        eq(tenants.status, 'active'),
        isNull(tenant_api_keys.revoked_at),
        or(isNull(tenant_api_keys.expires_at), gt(tenant_api_keys.expires_at, sql`now()`)),
      ));
    return context;
  }

  async listKeys(tenant_id: string, page: PageQuery) {
    return this.db.select(key_metadata).from(tenant_api_keys)
      .where(and(eq(tenant_api_keys.tenant_id, tenant_id), page.after ? gt(tenant_api_keys.id, page.after) : undefined))
      .orderBy(tenant_api_keys.id).limit(page.limit + 1);
  }

  async issueKey(tenant_id: string, key: NewKey) {
    const [issued] = await this.db.insert(tenant_api_keys).values({ ...key, tenant_id }).returning(key_metadata);
    if (!issued) {
      throw new Error('Key issuance returned no key');
    }
    return issued;
  }

  async revokeKey(tenant_id: string, key_id: string) {
    const [revoked] = await this.db.update(tenant_api_keys)
      .set({ revoked_at: sql`coalesce(${tenant_api_keys.revoked_at}, now())` })
      .where(and(eq(tenant_api_keys.tenant_id, tenant_id), eq(tenant_api_keys.id, key_id)))
      .returning(key_metadata);
    return revoked;
  }
}
