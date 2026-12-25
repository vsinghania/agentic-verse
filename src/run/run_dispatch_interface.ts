import type { BoundRun, DispatchReservation, TaskTerminalObservation } from './run.types.js';

export type DispatchOutcome =
  { kind: 'accepted'; task_id: string } | { kind: 'rejected' } | { kind: 'idempotency_conflict' } | { kind: 'unconfirmed' };
export type DispatchDiagnostic = 'association_conflict' | 'idempotency_conflict' | 'rejected_after_uncertainty' |
  'submission_rejected' | 'submission_unconfirmed';

export interface RunDispatchInterface {
  admitApiBatch(tenant_id: string, after: string | undefined, limit: number): Promise<string | undefined>;
  reserveWaitingRun(run: BoundRun): Promise<boolean>;
  reserve(tenant_id: string): Promise<DispatchReservation | undefined>;
  prepare(reservation: DispatchReservation): Promise<boolean>;
  finish(reservation: DispatchReservation, outcome: DispatchOutcome): Promise<DispatchDiagnostic | undefined>;
  scanBoundRuns(tenant_ids: string[], after: string | undefined, limit: number): Promise<BoundRun[]>;
  findUnmappedPending(tenant_ids: string[]): Promise<string | undefined>;
  reconcile(run: BoundRun, observation: TaskTerminalObservation): Promise<'terminal_divergence' | 'missing_local_result' | undefined>;
}
