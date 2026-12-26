import type { AttemptFinalizationInterface } from './attempt_finalization_interface.js';
import type { InvocationRepositoryInterface } from './repositories/invocation_repository_interface.js';
import type { RunAttemptRepositoryInterface, RunIdentity, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { AttemptOutcome } from './run.types.js';

export class AttemptFinalizationService implements AttemptFinalizationInterface {
  constructor(
    private readonly runs: RunRepositoryInterface,
    private readonly attempts: RunAttemptRepositoryInterface,
    private readonly invocations: InvocationRepositoryInterface,
  ) {}

  async finishAttempt(run: RunIdentity, attempt_id: string, outcome: AttemptOutcome): Promise<void> {
    await this.attempts.finishAttempt(run, attempt_id, outcome);
    if (outcome.status === 'SUCCEEDED') {
      await this.runs.appendRunEvent(run, 'attempt.succeeded', attempt_id);
      return;
    }

    await this.markUnfinishedInvocations(run, attempt_id);
    if (outcome.status === 'FAILED') {
      await this.runs.appendRunEvent(run, 'attempt.failed', attempt_id, outcome.error.code);
    } else {
      await this.runs.appendRunEvent(run, 'attempt.abandoned', attempt_id);
    }
  }

  // An interrupted invocation may already have taken effect, so recovery must see it as unknown.
  private async markUnfinishedInvocations(run: RunIdentity, attempt_id: string): Promise<void> {
    const unknown = await this.invocations.markUnknown(run, attempt_id);
    for (const invocation of unknown) {
      await this.runs.appendRunEvent(run, `${invocation.kind}.unknown`, attempt_id, undefined, { id: invocation.id });
    }
  }
}
