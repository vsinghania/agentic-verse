import type { CredentialMechanism } from '../credential/credential.types.js';

export type McpAuthBinding =
  | { scope: 'none' }
  | { scope: 'tenant'; credential_id: string; mechanism: CredentialMechanism }
  | { scope: 'subject'; discovery_subject_id: string; binding_key: string; mechanism: CredentialMechanism };

export interface McpServerInput {
  name: string;
  endpoint_url: string;
  auth: McpAuthBinding;
}

export type McpServerStatus = 'active' | 'disabled';

export interface McpServerPatch {
  name?: string | undefined;
  endpoint_url?: string | undefined;
  auth?: McpAuthBinding | undefined;
  status?: McpServerStatus | undefined;
}

export interface McpServerRecord extends McpServerInput {
  id: string;
  tenant_id: string;
  status: McpServerStatus;
  transport: 'streamable_http';
  revision: number;
  discovered_at: Date;
  created_at: Date;
  updated_at: Date;
}
