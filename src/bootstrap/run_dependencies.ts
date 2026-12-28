import type { Database } from '../platform/database/database.js';
import { DispatchRepository } from '../run/repositories/dispatch_repository.js';
import { InvocationRepository } from '../run/repositories/invocation_repository.js';
import { RunAttemptRepository } from '../run/repositories/run_attempt_repository.js';
import { RunRepository } from '../run/repositories/run_repository.js';
import { RunAttemptFinalizationService } from '../run/run_attempt_finalization_service.js';
import { RunAttemptService } from '../run/run_attempt_service.js';
import { RunDispatchService } from '../run/run_dispatch_service.js';
import { RunService } from '../run/run_service.js';
import { SessionRepository } from '../session/repositories/session_repository.js';
import { SessionService } from '../session/session_service.js';
import type { ControlPlaneDependencies } from './control_plane_dependencies.js';

export class RunDependencies {
  readonly session_service: SessionService;
  readonly run_service: RunService;
  readonly run_attempt_service: RunAttemptService;
  readonly run_dispatch_service: RunDispatchService;
  readonly run_repository: RunRepository;
  readonly run_attempt_repository: RunAttemptRepository;
  readonly dispatch_repository: DispatchRepository;

  constructor(database: Database, control_plane_dependencies: ControlPlaneDependencies) {
    const transactions = database.transactions;
    const { tenant_lock, subject_service, agent_service } = control_plane_dependencies;
    this.run_repository = new RunRepository(transactions);
    this.run_attempt_repository = new RunAttemptRepository(transactions);
    this.dispatch_repository = new DispatchRepository(transactions);
    const invocation_repository = new InvocationRepository(transactions);

    this.session_service = new SessionService(
      transactions,
      tenant_lock,
      subject_service,
      agent_service,
      new SessionRepository(transactions),
    );
    const run_attempt_finalization_service = new RunAttemptFinalizationService(
      this.run_repository,
      this.run_attempt_repository,
      invocation_repository,
    );
    this.run_attempt_service = new RunAttemptService(
      transactions,
      this.run_repository,
      this.run_attempt_repository,
      invocation_repository,
      run_attempt_finalization_service,
      this.session_service,
    );
    this.run_service = new RunService(
      transactions,
      tenant_lock,
      subject_service,
      agent_service,
      this.run_repository,
      this.run_attempt_repository,
      invocation_repository,
      this.dispatch_repository,
      this.session_service,
    );
    this.run_dispatch_service = new RunDispatchService(
      transactions,
      this.run_repository,
      this.run_attempt_repository,
      run_attempt_finalization_service,
      this.dispatch_repository,
      this.session_service,
      this.run_service,
    );
  }
}
