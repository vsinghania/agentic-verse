import { and, eq, isNull, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';
import type { ProvisioningReservation } from '../tenant_provisioning.types.js';
import { tenant_provisionings } from './tenant_provisioning.schema.js';
import type { TenantProvisioningRepositoryInterface } from './tenant_provisioning_repository_interface.js';

export class TenantProvisioningRepository implements TenantProvisioningRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async lockKey(idempotency_key: string) {
    await this.connections.requireTransaction().execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agenticverse.tenant_provisionings:${idempotency_key}`}, 0))`,
    );
  }

  async findReservation(idempotency_key: string): Promise<ProvisioningReservation | undefined> {
    const [row] = await this.connections.getConnection().select().from(tenant_provisionings)
      .where(eq(tenant_provisionings.idempotency_key, idempotency_key));
    return row && {
      idempotency_key: row.idempotency_key,
      tenant_id: row.tenant_id,
      fingerprint: { digest: row.request_fingerprint, key_id: row.fingerprint_key_id },
      initial_key_id: row.initial_key_id,
    };
  }

  async createReservation({ idempotency_key, tenant_id, fingerprint }: Omit<ProvisioningReservation, 'initial_key_id'>) {
    await this.connections.requireTransaction().insert(tenant_provisionings).values({
      idempotency_key,
      tenant_id,
      request_fingerprint: fingerprint.digest,
      fingerprint_key_id: fingerprint.key_id,
    });
  }

  async completeReservation(idempotency_key: string, initial_key_id: string) {
    const completed = await this.connections.requireTransaction().update(tenant_provisionings)
      .set({ initial_key_id, completed_at: sql`now()` })
      .where(and(eq(tenant_provisionings.idempotency_key, idempotency_key), isNull(tenant_provisionings.completed_at)))
      .returning({ tenant_id: tenant_provisionings.tenant_id });
    if (completed.length !== 1) {
      throw new Error('Tenant provisioning completion found no open reservation');
    }
  }
}
