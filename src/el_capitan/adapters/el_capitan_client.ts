import { WorkflowClient } from 'el-capitan-sdk';

import type { ElCapitanCredentials } from '../el_capitan.types.js';

export class ElCapitanClient {
  static create(credentials: ElCapitanCredentials): WorkflowClient {
    return WorkflowClient.create({
      endpoint: credentials.endpoint,
      api_key: credentials.api_key,
      attempt_timeout_ms: 1200,
      operation_timeout_ms: 2400,
    });
  }
}
