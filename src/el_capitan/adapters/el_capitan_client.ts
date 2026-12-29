import { WorkflowClient } from 'el-capitan-sdk';

import type { EngineAccess } from '../el_capitan.types.js';

export class ElCapitanClient {
  static create(engine_access: EngineAccess): WorkflowClient {
    return WorkflowClient.create({
      ...engine_access,
      attempt_timeout_ms: 1200,
      operation_timeout_ms: 2400,
    });
  }
}
