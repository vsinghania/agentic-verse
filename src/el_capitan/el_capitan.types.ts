import type { TenantMappingStatus } from '../tenant_mapping/tenant_mapping.types.js';

export interface ElCapitanCredentials {
  endpoint: string;
  api_key: string;
}

/** What the SDK needs to reach an engine. `MappingTransport` decides on the exception, which is never stored. */
export interface EngineAccess extends ElCapitanCredentials {
  /** The only origin outside loopback that may receive the API key over plain HTTP. */
  insecure_http_origin?: string;
}

export interface SessionDefinition {
  definition_version_id: string;
  content_hash: string;
  suspension_timeout_ms?: number | undefined;
}

/** One operator-supplied mapping. The broker URL contains credentials, so both it and the API key are secret. */
export interface ElCapitanMappingSettings {
  session_definition?: SessionDefinition | undefined;
  tenant_id: string;
  el_capitan_tenant_id: string;
  definition_version_id: string;
  content_hash: string;
  credentials: ElCapitanCredentials;
  broker_url: string;
  /** Execution slots of each subscribed definition in one worker process. Subscriptions never share slots. */
  concurrency_per_subscription: number;
}

/** One revision of a stored mapping. Its identity, endpoint and bound definitions never change between revisions. */
export interface ElCapitanMapping extends ElCapitanMappingSettings {
  id: string;
  revision: bigint;
}

export type MappingFailure = 'configuration_invalid' | 'credentials_unavailable' | 'transport_not_allowed';

export type ElCapitanMappingEntry = {
  id: string;
  tenant_id: string;
  revision: bigint;
  /** False when the mapping is disabled. A suspended tenant's mapping stays enabled, because its accepted work settles. */
  enabled: boolean;
} & ({ mapping: ElCapitanMapping; failure?: undefined } | { mapping?: undefined; failure: MappingFailure });

export interface MappingCredentialsInput {
  api_key: string;
  broker_url: string;
}

/** A requested connection. Without an endpoint, it uses the default of the deployment. */
export interface ElCapitanConnectionInput {
  endpoint?: string | undefined;
  api_key: string;
  concurrency_per_subscription: number;
}

/** Connects a local tenant to the El Capitan tenant that owns the API key. The engine supplies everything else. */
export interface ElCapitanConnection extends ElCapitanCredentials {
  concurrency_per_subscription: number;
}

/** What the engine reports for an API key. The broker URL contains credentials, so it is secret. */
export interface DiscoveredTenant {
  el_capitan_tenant_id: string;
  broker_url: string;
}

/** The exact definition versions that a mapping subscribes to. */
export type DefinitionPins = Required<
  Pick<ElCapitanMappingSettings, 'definition_version_id' | 'content_hash' | 'session_definition'>
>;

export interface MappingUpdateInput {
  concurrency_per_subscription?: number | undefined;
  session_definition?: SessionDefinition | undefined;
}

/** Safe to print. It never includes the API key, the broker URL or their ciphertext. */
export interface ElCapitanMappingView {
  id: string;
  tenant_id: string;
  el_capitan_tenant_id: string;
  status: TenantMappingStatus;
  revision: string;
  configuration: Omit<ElCapitanMappingSettings, 'tenant_id' | 'el_capitan_tenant_id' | 'credentials' | 'broker_url'> &
    { endpoint: string } | null;
  encryption_key_id: string;
  created_at: Date;
  updated_at: Date;
}
