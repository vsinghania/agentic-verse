import { Transactional } from '../lib/decorators/transaction_decorators.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { DispatchRepositoryInterface } from './repositories/dispatch_repository_interface.js';
import type { LockedRun, RunAttemptRepositoryInterface, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { BoundRun, DispatchReservation, RunError } from './run.types.js';
import type { DispatchOutcome, RunDispatchInterface, TaskTerminalStatus } from './run_dispatch_interface.js';

const RESERVATION_MS = 12_000;

export class RunDispatchService implements RunDispatchInterface {
  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly runs: RunRepositoryInterface,
    private readonly attempts: RunAttemptRepositoryInterface,
    private readonly outbox: DispatchRepositoryInterface,
  ) {}

  @Transactional((service: RunDispatchService) => service.transactions)
  async reserve(tenant_id: string) {
    return this.outbox.reserve(tenant_id, RESERVATION_MS);
  }

  @Transactional((service: RunDispatchService) => service.transactions)
  async prepare(reservation: DispatchReservation): Promise<boolean> {
    const run = await this.lockReservedRun(reservation);
    if (!run) {
      return false;
    }
    if (run.el_capitan_task_id) {
      await this.outbox.markDispatched(reservation, false);
      return false;
    }
    return run.status === 'QUEUED';
  }

  @Transactional((service: RunDispatchService) => service.transactions)
  async finish(reservation: DispatchReservation, outcome: DispatchOutcome) {
    const run = await this.lockReservedRun(reservation);
    if (!run) {
      return undefined;
    }
    if (run.el_capitan_task_id) {
      const conflict = outcome.kind === 'accepted' && outcome.task_id !== run.el_capitan_task_id;
      await this.outbox.markDispatched(reservation, conflict);
      return conflict ? 'association_conflict' as const : undefined;
    }
    if (run.status !== 'QUEUED') {
      return undefined;
    }
    if (outcome.kind === 'accepted') {
      await this.runs.bindTask(run, outcome.task_id);
      await this.outbox.markDispatched(reservation, false);
      return undefined;
    }
    // An earlier reservation may have submitted successfully even if a later response is definitive.
    if (outcome.kind === 'rejected' && reservation.attempt_count === 1) {
      const error: RunError = { code: 'dispatch_rejected', message: 'El Capitan rejected the run submission' };
      await this.runs.failRun(run, error);
      await this.runs.appendRunEvent(run, 'run.failed', undefined, error.code);
      await this.outbox.markRejected(reservation);
      return undefined;
    }
    const delay_ms = Math.min(60_000, 250 * 2 ** Math.min(reservation.attempt_count, 8));
    await this.outbox.defer(reservation, delay_ms);
    return undefined;
  }

  scanBoundRuns(tenant_ids: string[], after: string | undefined, limit: number) {
    return this.runs.listBoundRuns(tenant_ids, after, limit);
  }

  findUnmappedPending(tenant_ids: string[]) {
    return this.outbox.findUnmappedPending(tenant_ids);
  }

  @Transactional((service: RunDispatchService) => service.transactions)
  async reconcile(snapshot: BoundRun, status: TaskTerminalStatus) {
    const run = await this.runs.lockRunState(snapshot.tenant_id, snapshot.id);
    if (!run || run.el_capitan_task_id !== snapshot.el_capitan_task_id || run.status === 'FAILED') {
      return undefined;
    }
    if (run.status === 'SUCCEEDED') {
      return status === 'succeeded' ? undefined : 'terminal_divergence' as const;
    }
    if (run.status !== snapshot.status || run.active_attempt_id !== snapshot.active_attempt_id) {
      return undefined;
    }
    if (status === 'succeeded') {
      return 'missing_local_result' as const;
    }

    const attempt = run.active_attempt_id ? await this.attempts.findAttempt(run, run.active_attempt_id) : undefined;
    if (attempt?.status === 'RUNNING') {
      await this.attempts.finishAttempt(run, attempt.id, { status: 'ABANDONED' });
      await this.runs.appendRunEvent(run, 'attempt.abandoned', attempt.id);
    }
    const error = this.terminalFailure(status);
    await this.runs.failRun(run, error);
    await this.runs.appendRunEvent(run, 'run.failed', attempt?.id, error.code);
    return undefined;
  }

  private async lockReservedRun(reservation: DispatchReservation): Promise<LockedRun | undefined> {
    const run = await this.runs.lockRunState(reservation.tenant_id, reservation.run_id);
    return run?.source === 'api' && await this.outbox.lockReservation(reservation) ? run : undefined;
  }

  private terminalFailure(status: 'failed' | 'skipped'): RunError {
    if (status === 'skipped') {
      return { code: 'execution_skipped', message: 'El Capitan skipped the execution' };
    }
    return { code: 'execution_exhausted', message: 'El Capitan ended the execution without a result' };
  }
}
