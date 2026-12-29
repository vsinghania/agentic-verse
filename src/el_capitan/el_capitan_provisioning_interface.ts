import type {
  DefinitionPins, ElCapitanConnection, ElCapitanCredentials, ElCapitanMappingSettings, ElCapitanMappingView,
} from './el_capitan.types.js';

/** Connects a new local tenant to an existing El Capitan tenant. */
export interface ElCapitanProvisioningInterface extends ElCapitanMappingStorage {
  /** Checks what is known without a request, before anything is reserved. Throws ValidationError. */
  requireAcceptable(connection: ElCapitanConnection): void;
  /**
   * Confirms the El Capitan tenant and registers the execute definitions. It calls the engine, so it must run outside a
   * transaction. Repeating it finds the same definitions. Throws MappingUnavailableError.
   */
  prepareMapping(tenant_id: string, connection: ElCapitanConnection, signal: AbortSignal): Promise<ElCapitanMappingSettings>;
}

export interface ElCapitanMappingStorage {
  /** Stores a mapping that the engine confirmed, under the same rules as an import. Joins the caller's transaction. */
  storeVerified(settings: ElCapitanMappingSettings): Promise<ElCapitanMappingView>;
}

/** The engine requests that provisioning needs. All of them use the tenant's own API key. */
export interface ElCapitanTenantGateway {
  /** Requires the key to belong to exactly this tenant, and the tenant to be active. */
  verifyTenant(credentials: ElCapitanCredentials, el_capitan_tenant_id: string, signal: AbortSignal): Promise<void>;
  registerDefinitions(credentials: ElCapitanCredentials, signal: AbortSignal): Promise<DefinitionPins>;
}
