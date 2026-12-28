import type { PageQuery } from '../lib/pagination.js';
import type { McpServerStatus } from '../mcp_server/mcp_server.types.js';

export type RetrySafety = 'read_only' | 'idempotent' | 'non_idempotent' | 'unknown';

export interface ToolPatch {
  retry_safety?: RetrySafety | undefined;
  idempotency_key_supported?: boolean | undefined;
  enabled?: boolean | undefined;
}

export interface ToolListQuery extends PageQuery {
  mcp_server_id?: string | undefined;
}

export interface DiscoveredTool {
  native_name: string;
  description: string | null;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown> | null;
}

export interface ToolRecord extends DiscoveredTool {
  id: string;
  tenant_id: string;
  type: 'mcp' | 'built_in';
  mcp_server_id: string | null;
  retry_safety: RetrySafety;
  idempotency_key_supported: boolean;
  available: boolean;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface ToolWithServerStatus extends ToolRecord {
  server_status: McpServerStatus | null;
  server_revision: number | null;
}

/** A tool whose stored state permits execution now. The caller still checks the live connection and credentials. */
export interface ExecutableTool {
  id: string;
  mcp_server_id: string;
  native_name: string;
  description: string | null;
  input_schema: Record<string, unknown>;
  retry_safety: RetrySafety;
  idempotency_key_supported: boolean;
}

export interface ToolDetail extends ToolRecord {
  status: 'disabled' | 'available' | 'unavailable';
}
