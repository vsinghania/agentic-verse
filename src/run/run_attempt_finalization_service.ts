import type { RunAttemptFinalizationServiceInterface } from './run_attempt_finalization_service_interface.js';
import type { InvocationRepositoryInterface } from './repositories/invocation_repository_interface.js';
import type { RunAttemptRepositoryInterface, RunIdentity, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { AttemptOutcome } from './run.types.js';

export class RunAttemptFinalizationService implements RunAttemptFinalizationServiceInterface {
  constructor(
    private readonly run_repository: RunRepositoryInterface,
    private readonly run_attempt_repository: RunAttemptRepositoryInterface,
    private readonly invocation_repository: InvocationRepositoryInterface,
  ) {}

  async finishAttempt(run: RunIdentity, attempt_id: string, outcome: AttemptOutcome): Promise<void> {
    await this.run_attempt_repository.finishAttempt(run, attempt_id, outcome);
    if (outcome.status === 'SUCCEEDED') {
      await this.run_repository.appendRunEvent(run, 'attempt.succeeded', attempt_id);
      return;
    }

    await this.markUnfinishedInvocations(run, attempt_id);
    if (outcome.status === 'FAILED') {
      await this.run_repository.appendRunEvent(run, 'attempt.failed', attempt_id, outcome.error.code);
    } else {
      await this.run_repository.appendRunEvent(run, 'attempt.abandoned', attempt_id);
    }
  }

  // An interrupted invocation may already have taken effect, so recovery must see it as unknown.
  private async markUnfinishedInvocations(run: RunIdentity, attempt_id: string): Promise<void> {
    const unknown = await this.invocation_repository.markUnknown(run, attempt_id);
    for (const invocation of unknown) {
      await this.run_repository.appendRunEvent(run, `${invocation.kind}.unknown`, attempt_id, undefined, { id: invocation.id });
    }
  }
}
