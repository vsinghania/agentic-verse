import { ElCapitanClient } from 'el-capitan-sdk';

import type { EngineAccess } from '../el_capitan.types.js';

export class ElCapitanClientFactory {
  static create(engine_access: EngineAccess): ElCapitanClient {
    return ElCapitanClient.create({
      ...engine_access,
      attempt_timeout_ms: 1200,
      operation_timeout_ms: 2400,
    });
  }
}
