import { z } from 'zod';

import { page_query } from '../lib/pagination.js';

export const retry_safety = z.enum(['read_only', 'idempotent', 'non_idempotent', 'unknown']);
export const tool_patch = z.strictObject({
  retry_safety: retry_safety.optional(),
  enabled: z.boolean().optional(),
}).refine((value) => value.retry_safety !== undefined || value.enabled !== undefined);

export const tool_list_query = page_query.extend({ mcp_server_id: z.uuid().optional() });

export type ToolPatch = z.output<typeof tool_patch>;
export type ToolListQuery = z.output<typeof tool_list_query>;

export interface DiscoveredTool {
  native_name: string;
  description: string | null;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown> | null;
}
