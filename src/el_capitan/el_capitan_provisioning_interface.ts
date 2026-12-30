import type {
  DefinitionPins, DiscoveredTenant, ElCapitanConnection, ElCapitanConnectionInput, ElCapitanCredentials,
  ElCapitanMappingSettings, ElCapitanMappingView,
} from './el_capitan.types.js';

/** Connects a new local tenant to an existing El Capitan tenant. */
export interface ElCapitanProvisioningInterface extends ElCapitanMappingStorage {
  /** Fills in the deployment's default endpoint. Throws ValidationError if neither side names one. */
  resolveConnection(input: ElCapitanConnectionInput): ElCapitanConnection;
  /** Checks what is known without a request, before anything is reserved. Throws ValidationError. */
  requireAcceptable(connection: ElCapitanConnection): void;
  /**
   * Discovers the El Capitan tenant and its broker credentials, and registers the execute definitions. It calls the
   * engine, so it must run outside a transaction. Repeating it reads the current credentials and finds the same
   * definitions. Throws MappingUnavailableError.
   */
  prepareMapping(tenant_id: string, connection: ElCapitanConnection, signal: AbortSignal): Promise<ElCapitanMappingSettings>;
}

export interface ElCapitanMappingStorage {
  /** Stores a mapping that the engine confirmed, under the same rules as an import. Joins the caller's transaction. */
  storeVerified(settings: ElCapitanMappingSettings): Promise<ElCapitanMappingView>;
}

/** The engine requests that provisioning and credential refresh need. All of them use the tenant's own API key. */
export interface ElCapitanTenantGateway {
  /**
   * Reads which active tenant owns the key, then its current broker URL. It changes nothing in the engine. With an
   * expected tenant, a key of any other tenant is refused before broker credentials are read. Throws
   * MappingUnavailableError.
   */
  discoverTenant(
    credentials: ElCapitanCredentials,
    signal: AbortSignal,
    expected_tenant_id?: string,
  ): Promise<DiscoveredTenant>;
  registerDefinitions(credentials: ElCapitanCredentials, signal: AbortSignal): Promise<DefinitionPins>;
}
