import type { Database } from '../platform/database/database.js';
import { DispatchRepository } from '../run/repositories/dispatch_repository.js';
import { RunAttemptRepository } from '../run/repositories/run_attempt_repository.js';
import { RunRepository } from '../run/repositories/run_repository.js';
import { RunService } from '../run/run_service.js';
import type { RegistryDependencies } from './registry_dependencies.js';

export class RunDependencies {
  readonly runs: RunRepository;
  readonly attempts: RunAttemptRepository;
  readonly outbox: DispatchRepository;
  readonly admission: RunService;

  constructor(database: Database, registry: RegistryDependencies) {
    const transactions = database.transactions;
    this.runs = new RunRepository(transactions);
    this.attempts = new RunAttemptRepository(transactions, this.runs);
    this.outbox = new DispatchRepository(transactions);
    this.admission = new RunService(
      transactions,
      registry.tenants,
      registry.subjects,
      registry.agents,
      this.runs,
      this.attempts,
      this.outbox,
    );
  }
}
