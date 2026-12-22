import { z } from 'zod';

import { credential_binding_key, credential_mechanism } from '../credential/types/credential.types.js';

export const mcp_auth_binding = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('none') }),
  z.strictObject({
    scope: z.literal('tenant'),
    credential_id: z.uuid(),
    mechanism: credential_mechanism,
  }),
  z.strictObject({
    scope: z.literal('subject'),
    discovery_subject_id: z.uuid(),
    binding_key: credential_binding_key,
    mechanism: credential_mechanism,
  }),
]);

const endpoint_url = z.string().trim().min(1).max(2048);
const name = z.string().trim().min(1).max(120);

export const mcp_server_input = z.strictObject({
  name,
  endpoint_url,
  auth: mcp_auth_binding.default({ scope: 'none' }),
});

export const mcp_server_patch = z.strictObject({
  name: name.optional(),
  endpoint_url: endpoint_url.optional(),
  auth: mcp_auth_binding.optional(),
  status: z.enum(['active', 'disabled']).optional(),
}).refine((value) =>
  value.name !== undefined || value.endpoint_url !== undefined || value.auth !== undefined || value.status !== undefined,
);

export type McpAuthBinding = z.output<typeof mcp_auth_binding>;
export type McpServerInput = z.output<typeof mcp_server_input>;
export type McpServerPatch = z.output<typeof mcp_server_patch>;
