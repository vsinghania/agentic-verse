import type { JsonValue } from '../lib/json.types.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { AttemptIdentity } from './run.types.js';

export interface RunExecutionInterface {
  executeRun(
    context: TenantIdentity,
    run_id: string,
    source: 'api' | 'el_capitan',
    identity: AttemptIdentity,
    execution_signal: AbortSignal,
  ): Promise<{ run_id: string; output: JsonValue }>;
}
