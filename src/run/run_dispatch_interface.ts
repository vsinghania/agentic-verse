import type { BoundRun, DispatchReservation } from './run.types.js';

export type DispatchOutcome =
  { kind: 'accepted'; task_id: string } | { kind: 'rejected' } | { kind: 'unconfirmed' };
export type TaskTerminalStatus = 'succeeded' | 'failed' | 'skipped';

export interface RunDispatchInterface {
  reserve(tenant_id: string): Promise<DispatchReservation | undefined>;
  prepare(reservation: DispatchReservation): Promise<boolean>;
  finish(reservation: DispatchReservation, outcome: DispatchOutcome): Promise<'association_conflict' | undefined>;
  scanBoundRuns(tenant_ids: string[], after: string | undefined, limit: number): Promise<BoundRun[]>;
  findUnmappedPending(tenant_ids: string[]): Promise<string | undefined>;
  reconcile(run: BoundRun, status: TaskTerminalStatus): Promise<'terminal_divergence' | 'missing_local_result' | undefined>;
}
