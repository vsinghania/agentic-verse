import type { ProvisioningReservation } from '../tenant_provisioning.types.js';

export interface TenantProvisioningRepositoryInterface {
  /** Orders every writer of one idempotency key until the active transaction ends, even before its row exists. */
  lockKey(idempotency_key: string): Promise<void>;
  findReservation(idempotency_key: string): Promise<ProvisioningReservation | undefined>;
  createReservation(reservation: Omit<ProvisioningReservation, 'initial_key_id'>): Promise<void>;
  /** Records the first key and the completion time once. Requires an active transaction. */
  completeReservation(idempotency_key: string, initial_key_id: string): Promise<void>;
}
