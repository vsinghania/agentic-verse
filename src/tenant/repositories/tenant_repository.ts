import { and, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { Transactional } from '../../lib/decorators/transaction_decorators.js';
import { NotFoundError, TenantSuspendedError } from '../../lib/app_error.js';
import type { TenantLockInterface } from '../tenant_lock_interface.js';
import type { ConnectionProviderInterface, TransactionManagerInterface } from '../../platform/transaction/transaction_interface.js';

import type { PageQuery } from '../../lib/pagination.js';
import { PostgresError } from '../../platform/database/postgres_error.js';
import { tenant_api_keys } from './tenant_api_key.schema.js';
import { tenants } from './tenant.schema.js';
import type { TenantRecord } from '../tenant.types.js';
import type { TenantRepositoryInterface, NewKey, NewTenant } from './tenant_repository_interface.js';

const key_metadata = {
  id: tenant_api_keys.id,
  label: tenant_api_keys.label,
  expires_at: tenant_api_keys.expires_at,
  revoked_at: tenant_api_keys.revoked_at,
  created_at: tenant_api_keys.created_at,
};

const tenant_record = {
  id: tenants.id,
  name: tenants.name,
  kind: tenants.kind,
  status: tenants.status,
  created_at: tenants.created_at,
  updated_at: tenants.updated_at,
};

export class TenantRepository implements TenantRepositoryInterface, TenantLockInterface {
  constructor(
    private readonly connections: ConnectionProviderInterface<NodePgDatabase>,
    private readonly transactions: TransactionManagerInterface,
  ) {}

  async acquireActive(tenant_id: string): Promise<void> {
    if (await this.acquire(tenant_id) !== 'active') {
      throw new TenantSuspendedError();
    }
  }

  async acquire(tenant_id: string) {
    const tenant = await this.lockTenant(tenant_id);
    if (!tenant) {
      throw new NotFoundError();
    }
    return tenant.status;
  }

  async lockTenant(tenant_id: string) {
    // A common lock orders same-tenant graph changes, including the first import, and status changes with admission.
    const [tenant] = await this.connections.requireTransaction().select(tenant_record)
      .from(tenants).where(eq(tenants.id, tenant_id)).for('no key update');
    return tenant;
  }

  async findTenant(tenant_id: string) {
    const [tenant] = await this.connections.getConnection().select(tenant_record)
      .from(tenants).where(eq(tenants.id, tenant_id));
    return tenant;
  }

  async listTenants(page: PageQuery) {
    return this.connections.getConnection().select(tenant_record).from(tenants)
      .where(page.after ? gt(tenants.id, page.after) : undefined)
      .orderBy(tenants.id).limit(page.limit + 1);
  }

  async reserveTenant(tenant: NewTenant) {
    await this.connections.getConnection().insert(tenants).values({ ...tenant, status: 'provisioning' });
  }

  async activateTenant(tenant_id: string) {
    const activated = await this.connections.requireTransaction().update(tenants)
      .set({ status: 'active', updated_at: sql`now()` })
      .where(and(eq(tenants.id, tenant_id), eq(tenants.status, 'provisioning'))).returning({ id: tenants.id });
    return activated.length === 1;
  }

  async updateTenant(tenant_id: string, change: Pick<TenantRecord, 'name' | 'status'>) {
    const [updated] = await this.connections.getConnection().update(tenants)
      .set({ ...change, updated_at: sql`now()` }).where(eq(tenants.id, tenant_id)).returning(tenant_record);
    return updated;
  }

  async findActiveTenant(tenant_id: string) {
    const [tenant] = await this.connections.getConnection().select({ tenant_id: tenants.id, kind: tenants.kind })
      .from(tenants).where(and(eq(tenants.id, tenant_id), eq(tenants.status, 'active')));
    return tenant;
  }

  async provisionTenant(tenant: NewTenant, key: NewKey) {
    try {
      return await this.insertTenantAndKey(tenant, key);
    } catch (error) {
      if (PostgresError.isConstraint(error, '23505', 'tenants_one_platform')) {
        return null;
      }
      throw error;
    }
  }

  @Transactional((repository: TenantRepository) => repository.transactions)
  private async insertTenantAndKey(tenant: NewTenant, key: NewKey) {
    const transaction = this.connections.requireTransaction();
    await transaction.insert(tenants).values(tenant);
    const [created] = await transaction.insert(tenant_api_keys)
      .values({ ...key, tenant_id: tenant.id }).returning(key_metadata);
    if (!created) {
      throw new Error('Tenant provisioning returned no key');
    }
    return created;
  }

  async findActiveKey(key_digest: string) {
    const [row] = await this.connections.getConnection().select({
      tenant_id: tenants.id,
      key_id: tenant_api_keys.id,
      kind: tenants.kind,
      status: tenants.status,
    }).from(tenant_api_keys).innerJoin(tenants, eq(tenants.id, tenant_api_keys.tenant_id))
      .where(and(
        eq(tenant_api_keys.key_digest, key_digest),
        isNull(tenant_api_keys.revoked_at),
        or(isNull(tenant_api_keys.expires_at), gt(tenant_api_keys.expires_at, sql`now()`)),
      ));
    if (!row) {
      return undefined;
    }
    const { status, ...context } = row;
    return { context, status };
  }

  async listKeys(tenant_id: string, page: PageQuery) {
    return this.connections.getConnection().select(key_metadata).from(tenant_api_keys)
      .where(and(eq(tenant_api_keys.tenant_id, tenant_id), page.after ? gt(tenant_api_keys.id, page.after) : undefined))
      .orderBy(tenant_api_keys.id).limit(page.limit + 1);
  }

  async issueKey(tenant_id: string, key: NewKey) {
    const [issued] = await this.connections.getConnection().insert(tenant_api_keys).values({ ...key, tenant_id }).returning(key_metadata);
    if (!issued) {
      throw new Error('Key issuance returned no key');
    }
    return issued;
  }

  async revokeKey(tenant_id: string, key_id: string) {
    const [revoked] = await this.connections.getConnection().update(tenant_api_keys)
      .set({ revoked_at: sql`coalesce(${tenant_api_keys.revoked_at}, now())` })
      .where(and(eq(tenant_api_keys.tenant_id, tenant_id), eq(tenant_api_keys.id, key_id)))
      .returning(key_metadata);
    return revoked;
  }
}
