import { and, eq, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { DatabaseUnavailableError } from '../../lib/app_error.js';
import { PostgresError } from '../../platform/database/postgres_error.js';
import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';
import { tenants } from '../../tenant/repositories/tenant.schema.js';
import type { TargetProduct, TenantMappingRecord } from '../tenant_mapping.types.js';
import { tenant_mappings } from './tenant_mapping.schema.js';
import type {
  StoredNewTenantMapping, StoredTenantMappingChange, TenantMappingRepositoryInterface,
} from './tenant_mapping_repository_interface.js';

const UNIQUE_CONSTRAINTS = ['tenant_mappings_tenant_product_unique', 'tenant_mappings_product_target_unique'];

export class TenantMappingRepository implements TenantMappingRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async lockProduct(product: TargetProduct) {
    // There may be no row to lock yet, so an advisory lock orders the first writers too.
    await this.connections.requireTransaction().execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agenticverse.tenant_mappings:${product}`}, 0))`,
    );
  }

  async listMappings(product: TargetProduct, limit: number) {
    try {
      const rows = await this.connections.getConnection().select({ mapping: tenant_mappings, tenant: tenants })
        .from(tenant_mappings).innerJoin(tenants, eq(tenants.id, tenant_mappings.tenant_id))
        .where(eq(tenant_mappings.target_product, product)).orderBy(tenant_mappings.id).limit(limit);
      return rows.map((row) => this.toRecord(row.mapping, row.tenant));
    } catch (error) {
      // Callers must tell an unreadable set from an empty one, and an outage from a defect.
      if (PostgresError.isUnavailable(error)) {
        throw new DatabaseUnavailableError('Tenant mappings could not be read', { cause: error });
      }
      throw error;
    }
  }

  async countMappings(product: TargetProduct) {
    return this.connections.getConnection().$count(tenant_mappings, eq(tenant_mappings.target_product, product));
  }

  async findAuthority(product: TargetProduct, id: string) {
    const [row] = await this.connections.getConnection().select({
      tenant_id: tenants.id,
      kind: tenants.kind,
      status: tenants.status,
      mapping_status: tenant_mappings.status,
      revision: tenant_mappings.revision,
    }).from(tenant_mappings).innerJoin(tenants, eq(tenants.id, tenant_mappings.tenant_id)).where(and(
      eq(tenant_mappings.target_product, product),
      eq(tenant_mappings.id, id),
    ));
    if (!row) {
      return undefined;
    }
    const { tenant_id, kind, revision } = row;
    return {
      mapping_active: row.mapping_status === 'active',
      tenant: this.isReady(row) ? { tenant_id, kind } : undefined,
      revision,
    };
  }

  async createMapping(mapping: StoredNewTenantMapping) {
    try {
      await this.connections.getConnection().insert(tenant_mappings).values(mapping);
    } catch (error) {
      if (UNIQUE_CONSTRAINTS.some((constraint) => PostgresError.isConstraint(error, '23505', constraint))) {
        return undefined;
      }
      throw error;
    }
    return this.requireMapping(mapping.id);
  }

  async updateMapping(
    mapping: Pick<TenantMappingRecord, 'id' | 'target_product' | 'revision'>,
    change: StoredTenantMappingChange,
  ) {
    const [updated] = await this.connections.getConnection().update(tenant_mappings).set({
      ...change,
      revision: sql`${tenant_mappings.revision} + 1`,
      updated_at: sql`now()`,
    }).where(and(
      eq(tenant_mappings.id, mapping.id),
      eq(tenant_mappings.target_product, mapping.target_product),
      eq(tenant_mappings.revision, mapping.revision),
    )).returning({ id: tenant_mappings.id });
    return updated && this.requireMapping(updated.id);
  }

  private async requireMapping(id: string): Promise<TenantMappingRecord> {
    const [row] = await this.connections.getConnection().select({ mapping: tenant_mappings, tenant: tenants })
      .from(tenant_mappings).innerJoin(tenants, eq(tenants.id, tenant_mappings.tenant_id))
      .where(eq(tenant_mappings.id, id));
    if (!row) {
      throw new Error('Written tenant mapping could not be read');
    }
    return this.toRecord(row.mapping, row.tenant);
  }

  private toRecord(
    mapping: typeof tenant_mappings.$inferSelect,
    tenant: typeof tenants.$inferSelect,
  ): TenantMappingRecord {
    return { ...mapping, tenant_ready: this.isReady(tenant) };
  }

  private isReady(tenant: Pick<typeof tenants.$inferSelect, 'kind' | 'status'>): boolean {
    return tenant.kind === 'customer' && tenant.status !== 'provisioning';
  }
}
