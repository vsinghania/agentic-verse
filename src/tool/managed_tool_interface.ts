import type { JsonValue } from '../lib/json.types.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { RetrySafety } from './tool.types.js';

export interface ManagedTool {
  id: string;
  server_id: string;
  name: string;
  description: string;
  schema: Record<string, unknown>;
  retry_safety: RetrySafety;
  keyed: boolean;
  definition_hash: string;
}

export interface PreparedTool {
  binding_hash: string;
  invoke(operation_id: string | null, signal: AbortSignal): Promise<{
    status: 'COMPLETED' | 'FAILED' | 'UNKNOWN';
    output: JsonValue;
    error?: string;
  }>;
}

export interface ManagedToolInterface {
  loadTool(tenant: TenantIdentity, id: string): Promise<ManagedTool | undefined>;
  prepareTool(
    tenant: TenantIdentity,
    subject_id: string | null,
    tool: ManagedTool,
    args: Record<string, JsonValue>,
  ): Promise<PreparedTool | undefined>;
}
