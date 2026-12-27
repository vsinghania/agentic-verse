import type { LockedRun, RunAttemptRepositoryInterface, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { AttemptIdentity, AttemptOwner, AttemptView } from './run.types.js';
import { RunOwnershipLost } from './run_execution_error.js';

/** Decides whether one attempt still owns its run. Every fenced execution write goes through this check. */
export class AttemptOwnership {
  constructor(
    private readonly runs: RunRepositoryInterface,
    private readonly attempts: RunAttemptRepositoryInterface,
  ) {}

  /**
   * Requires the caller's transaction. Validates after taking the run lock, which stays held until that transaction
   * ends, so ownership cannot change before the caller's writes commit.
   */
  async requireOwner(owner: AttemptOwner, execution_signal: AbortSignal): Promise<LockedRun> {
    const run = await this.runs.lockRunState(owner.tenant_id, owner.run_id);
    execution_signal.throwIfAborted();
    if (!run || !this.holdsRun(run, owner)) {
      throw new RunOwnershipLost();
    }
    const current = await this.attempts.findAttempt(run, owner.local_attempt_id);
    if (!current || current.status !== 'RUNNING' || !this.matchesIdentity(current, owner)) {
      throw new RunOwnershipLost();
    }
    return run;
  }

  matchesIdentity(attempt: AttemptView, identity: AttemptIdentity): boolean {
    return attempt.el_capitan_attempt_id === identity.attempt_id && attempt.fencing_token === identity.fencing_token &&
      attempt.worker_id === identity.worker_id;
  }

  private holdsRun(run: LockedRun, owner: AttemptOwner): boolean {
    const holds_session_slot = !run.session || run.session.active_run_id === run.id;
    return run.status === 'RUNNING' && run.el_capitan_task_id === owner.task_id &&
      run.active_attempt_id === owner.local_attempt_id && holds_session_slot;
  }
}
