import type { RunIdentity } from './repositories/run_repository_interface.js';
import type { AttemptOutcome } from './run.types.js';

export interface RunAttemptFinalizationServiceInterface {
  /**
   * Ends a running attempt and appends its canonical events. Call it in the transaction that holds the run lock.
   * The caller owns the run state and the run event that follows.
   */
  finishAttempt(run: RunIdentity, attempt_id: string, outcome: AttemptOutcome): Promise<void>;
}
