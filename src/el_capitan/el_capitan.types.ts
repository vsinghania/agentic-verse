export interface ElCapitanCredentials {
  endpoint: string;
  api_key: string;
}

export interface SessionDefinition {
  definition_version_id: string;
  content_hash: string;
  suspension_timeout_ms?: number | undefined;
}

export interface TenantMapping {
  session_definition?: SessionDefinition | undefined;
  tenant_id: string;
  el_capitan_tenant_id: string;
  definition_version_id: string;
  content_hash: string;
  credentials: ElCapitanCredentials;
  broker_url?: string | undefined;
  concurrency: number;
}
