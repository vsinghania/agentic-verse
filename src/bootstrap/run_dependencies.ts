import { SessionRepository } from '../session/repositories/session_repository.js';
import { SessionService } from '../session/session_service.js';
import { AttemptFinalizationService } from '../run/attempt_finalization_service.js';
import { RunDispatchService } from '../run/run_dispatch_service.js';
import type { Database } from '../platform/database/database.js';
import { DispatchRepository } from '../run/repositories/dispatch_repository.js';
import { InvocationRepository } from '../run/repositories/invocation_repository.js';
import { RunAttemptRepository } from '../run/repositories/run_attempt_repository.js';
import { RunRepository } from '../run/repositories/run_repository.js';
import { RunAttemptService } from '../run/run_attempt_service.js';
import { RunService } from '../run/run_service.js';
import type { RegistryDependencies } from './registry_dependencies.js';

export class RunDependencies {
  readonly sessions: SessionService;
  readonly dispatch: RunDispatchService;
  readonly runs: RunRepository;
  readonly attempts: RunAttemptRepository;
  readonly attempt_service: RunAttemptService;
  readonly outbox: DispatchRepository;
  readonly admission: RunService;

  constructor(database: Database, registry: RegistryDependencies) {
    const transactions = database.transactions;
    this.sessions = new SessionService(
      transactions,
      registry.tenants,
      registry.subjects,
      registry.agents,
      new SessionRepository(transactions),
    );
    this.runs = new RunRepository(transactions);
    const invocations = new InvocationRepository(transactions);
    this.attempts = new RunAttemptRepository(transactions);
    const finalization = new AttemptFinalizationService(this.runs, this.attempts, invocations);
    this.attempt_service = new RunAttemptService(
      transactions,
      this.runs,
      this.attempts,
      invocations,
      finalization,
      this.sessions,
    );
    this.outbox = new DispatchRepository(transactions);
    this.admission = new RunService(
      transactions,
      registry.tenants,
      registry.subjects,
      registry.agents,
      this.runs,
      this.attempts,
      invocations,
      this.outbox,
      this.sessions,
    );
    this.dispatch = new RunDispatchService(
      transactions,
      this.runs,
      this.attempts,
      finalization,
      this.outbox,
      this.sessions,
      this.admission,
    );
  }
}
