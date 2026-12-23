import type { DispatchReservation } from '../run.types.js';

export interface DispatchRepositoryInterface {
  findUnmappedPending(tenant_ids: string[]): Promise<string | undefined>;
  enqueue(tenant_id: string, run_id: string): Promise<void>;
  reserve(tenant_id: string, lease_ms: number): Promise<DispatchReservation | undefined>;
  lockReservation(reservation: DispatchReservation): Promise<boolean>;
  markDispatched(reservation: DispatchReservation, association_conflict: boolean): Promise<void>;
  defer(reservation: DispatchReservation, delay_ms: number): Promise<void>;
  markRejected(reservation: DispatchReservation): Promise<void>;
}
