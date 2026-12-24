import type { DispatchReservation, SubmissionPolicy } from '../run.types.js';

export type DispatchRetryReason = 'submission_unconfirmed' | 'rejected_after_uncertainty';
export type DispatchRejection = 'submission_rejected' | 'idempotency_conflict';

export interface DispatchRepositoryInterface {
  findUnmappedPending(tenant_ids: string[]): Promise<string | undefined>;
  enqueue(tenant_id: string, run_id: string, policy: SubmissionPolicy): Promise<void>;
  reserve(tenant_id: string, lease_ms: number): Promise<DispatchReservation | undefined>;
  lockReservation(reservation: DispatchReservation, expected_prepared_count: number): Promise<boolean>;
  countPreparedSubmission(reservation: DispatchReservation): Promise<void>;
  markDispatched(reservation: DispatchReservation, association_conflict: boolean): Promise<void>;
  defer(reservation: DispatchReservation, delay_ms: number, reason: DispatchRetryReason): Promise<void>;
  markRejected(reservation: DispatchReservation, reason: DispatchRejection): Promise<void>;
}
