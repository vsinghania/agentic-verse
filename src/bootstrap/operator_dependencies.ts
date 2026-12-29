import { OperatorService } from '../operator/operator_service.js';
import { OperatorApiKeyRepository } from '../operator/repositories/operator_api_key_repository.js';
import type { Database } from '../platform/database/database.js';

/** Shared by the API, which authenticates operators, and the CLI, which manages their keys. */
export class OperatorDependencies {
  readonly operator_service: OperatorService;

  constructor(database: Database) {
    this.operator_service = new OperatorService(new OperatorApiKeyRepository(database.transactions));
  }
}
