export interface ElCapitanCredentials {
  endpoint: string;
  api_key: string;
}

export interface TenantMapping {
  tenant_id: string;
  el_capitan_tenant_id: string;
  definition_version_id: string;
  content_hash: string;
  credentials: ElCapitanCredentials;
  broker_url?: string | undefined;
  concurrency: number;
}
