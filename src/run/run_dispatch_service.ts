import type { SessionAdmission } from '../session/session_service_interface.js';
import type { SessionRunAdmission } from './run_service_interface.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { AttemptFinalizationInterface } from './attempt_finalization_interface.js';
import type { DispatchRepositoryInterface } from './repositories/dispatch_repository_interface.js';
import type { LockedRun, RunAttemptRepositoryInterface, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { BoundRun, DispatchReservation, RunError, TaskTerminalObservation } from './run.types.js';
import type { DispatchDiagnostic, DispatchOutcome, RunDispatchInterface } from './run_dispatch_interface.js';

const RESERVATION_MS = 12_000;

export class RunDispatchService implements RunDispatchInterface {
  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly runs: RunRepositoryInterface,
    private readonly attempts: RunAttemptRepositoryInterface,
    private readonly finalization: AttemptFinalizationInterface,
    private readonly outbox: DispatchRepositoryInterface,
    private readonly sessions: SessionAdmission,
    private readonly admission: SessionRunAdmission,
  ) {}

  @Transactional((service: RunDispatchService) => service.transactions)
  async reserve(tenant_id: string) {
    return this.outbox.reserve(tenant_id, RESERVATION_MS);
  }

  @Transactional((service: RunDispatchService) => service.transactions)
  async prepare(reservation: DispatchReservation): Promise<boolean> {
    const run = await this.lockReservedRun(reservation, reservation.prepared_count);
    if (!run) {
      return false;
    }
    if (run.el_capitan_task_id) {
      await this.outbox.markDispatched(reservation, false);
      return false;
    }
    if (run.status !== 'QUEUED') {
      return false;
    }
    // A committed preparation might have sent the request even if its response was lost.
    await this.outbox.countPreparedSubmission(reservation);
    return true;
  }

  @Transactional((service: RunDispatchService) => service.transactions)
  async finish(reservation: DispatchReservation, outcome: DispatchOutcome): Promise<DispatchDiagnostic | undefined> {
    const prepared_count = reservation.prepared_count + 1;
    const run = await this.lockReservedRun(reservation, prepared_count);
    if (!run) {
      return undefined;
    }
    if (run.el_capitan_task_id) {
      return this.keepExistingBinding(reservation, run.el_capitan_task_id, outcome);
    }
    if (run.status !== 'QUEUED') {
      return undefined;
    }
    if (outcome.kind === 'accepted') {
      await this.runs.bindTask(run, outcome.task_id);
      await this.outbox.markDispatched(reservation, false);
      return undefined;
    }

    // After an earlier uncertain submission, a plain rejection no longer proves that the engine has no task.
    if (outcome.kind === 'idempotency_conflict' || outcome.kind === 'rejected' && prepared_count === 1) {
      return this.failRejectedSubmission(run, reservation, outcome.kind);
    }
    const reason = outcome.kind === 'rejected' ? 'rejected_after_uncertainty' : 'submission_unconfirmed';
    await this.outbox.defer(reservation, this.calculateBackoffMs(prepared_count), reason);
    return reason;
  }

  scanBoundRuns(tenant_ids: string[], after: string | undefined, limit: number) {
    return this.runs.listBoundRuns(tenant_ids, after, limit);
  }

  findUnmappedPending(tenant_ids: string[]) {
    return this.outbox.findUnmappedPending(tenant_ids);
  }

  @Transactional((service: RunDispatchService) => service.transactions)
  async reconcile(snapshot: BoundRun, observation: TaskTerminalObservation) {
    const run = await this.runs.lockRunState(snapshot.tenant_id, snapshot.id);
    if (!run || run.el_capitan_terminal_status !== null || !this.matchesSnapshot(run, snapshot)) {
      return undefined;
    }
    const status = observation === 'task_timeout' ? 'failed' : observation;
    await this.runs.recordTerminalObservation(run, status);
    if (run.status === 'SUCCEEDED' || run.status === 'FAILED') {
      const local_succeeded = run.status === 'SUCCEEDED';
      const engine_succeeded = status === 'succeeded';
      return local_succeeded === engine_succeeded ? undefined : 'terminal_divergence' as const;
    }

    const attempt = run.active_attempt_id ? await this.attempts.findAttempt(run, run.active_attempt_id) : undefined;
    if (attempt?.status === 'RUNNING') {
      await this.finalization.finishAttempt(run, attempt.id, { status: 'ABANDONED' });
    }
    const error = this.terminalFailure(observation);
    await this.failRun(run, error);
    await this.runs.appendRunEvent(run, 'run.failed', attempt?.id, error.code);
    return observation === 'succeeded' ? 'missing_local_result' as const : undefined;
  }

  async admitApiBatch(tenant_id: string, after: string | undefined, limit: number) {
    const rows = await this.runs.listEligibleApiRuns(tenant_id, after, limit);
    for (const run of rows) {
      await this.admission.reserveSessionRun(tenant_id, run.id);
    }
    return rows.length === limit ? rows.at(-1)?.id : undefined;
  }

  reserveWaitingRun(run: BoundRun) {
    return this.admission.reserveSessionRun(run.tenant_id, run.id, run.el_capitan_task_id);
  }

  // The first committed binding wins, whether the coordinator or a worker made it.
  private async keepExistingBinding(
    reservation: DispatchReservation,
    bound_task_id: string,
    outcome: DispatchOutcome,
  ): Promise<DispatchDiagnostic | undefined> {
    const conflict = outcome.kind === 'accepted' && outcome.task_id !== bound_task_id;
    await this.outbox.markDispatched(reservation, conflict);
    return conflict ? 'association_conflict' : undefined;
  }

  private async failRejectedSubmission(
    run: LockedRun,
    reservation: DispatchReservation,
    kind: 'idempotency_conflict' | 'rejected',
  ): Promise<DispatchDiagnostic> {
    const conflict = kind === 'idempotency_conflict';
    const reason = conflict ? 'idempotency_conflict' : 'submission_rejected';
    const error: RunError = {
      code: 'dispatch_rejected',
      message: conflict
        ? 'El Capitan already assigned the run idempotency key to different content'
        : 'El Capitan rejected the run submission',
    };
    await this.failRun(run, error);
    await this.runs.appendRunEvent(run, 'run.failed', undefined, error.code);
    await this.outbox.markRejected(reservation, reason);
    return reason;
  }

  private calculateBackoffMs(prepared_count: number): number {
    return Math.min(60_000, 250 * 2 ** Math.min(prepared_count, 8));
  }

  private async failRun(run: LockedRun, error: RunError) {
    await this.runs.failRun(run, error);
    if (run.session?.active_run_id === run.id) {
      await this.sessions.finishRun(run.session, run.id, null);
    }
  }

  private async lockReservedRun(
    reservation: DispatchReservation,
    expected_prepared_count: number,
  ): Promise<LockedRun | undefined> {
    const run = await this.runs.lockRunState(reservation.tenant_id, reservation.run_id);
    if (run?.source === 'api' && await this.outbox.lockReservation(reservation, expected_prepared_count)) {
      return run;
    }
    return undefined;
  }

  private matchesSnapshot(run: LockedRun, snapshot: BoundRun): boolean {
    return run.el_capitan_task_id === snapshot.el_capitan_task_id && run.status === snapshot.status &&
      run.active_attempt_id === snapshot.active_attempt_id;
  }

  private terminalFailure(observation: TaskTerminalObservation): RunError {
    if (observation === 'succeeded') {
      return { code: 'missing_local_result', message: 'El Capitan reported success without a committed run result' };
    }
    if (observation === 'task_timeout') {
      return { code: 'task_timeout', message: 'The overall El Capitan task deadline elapsed' };
    }
    if (observation === 'skipped') {
      return { code: 'execution_skipped', message: 'El Capitan skipped the execution' };
    }
    return { code: 'execution_exhausted', message: 'El Capitan ended the execution without a result' };
  }
}
