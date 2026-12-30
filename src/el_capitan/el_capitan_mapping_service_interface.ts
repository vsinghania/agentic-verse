import type {
  ElCapitanMappingSettings, ElCapitanMappingView, MappingCredentialsInput, MappingUpdateInput,
} from './el_capitan.types.js';

/** Operator use cases. The optional expected revision rejects a decision based on an older listing. */
export interface ElCapitanMappingServiceInterface {
  listMappings(): Promise<ElCapitanMappingView[]>;
  /** Finds the mapping of one local tenant, whatever its status is. */
  findTenantMapping(tenant_id: string): Promise<ElCapitanMappingView | undefined>;
  /** Commits every mapping or none. An identical stored mapping is left unchanged. */
  importMappings(settings: ElCapitanMappingSettings[], signal: AbortSignal): Promise<ElCapitanMappingView[]>;
  enableMapping(id: string, signal: AbortSignal, expected_revision?: bigint): Promise<ElCapitanMappingView>;
  disableMapping(id: string, expected_revision?: bigint): Promise<ElCapitanMappingView>;
  /**
   * Reads the current broker credentials from El Capitan, with the stored API key or its replacement, and stores both.
   * It never rotates anything there. Unchanged credentials keep the revision, so no worker restarts.
   */
  refreshCredentials(
    id: string,
    replacement_api_key: string | undefined,
    signal: AbortSignal,
    expected_revision?: bigint,
  ): Promise<ElCapitanMappingView>;
  /** Stores credentials that the operator supplies, for engines or broker users that El Capitan cannot report. */
  rotateCredentials(
    id: string,
    credentials: MappingCredentialsInput,
    signal: AbortSignal,
    expected_revision?: bigint,
  ): Promise<ElCapitanMappingView>;
  updateMapping(
    id: string,
    update: MappingUpdateInput,
    signal: AbortSignal,
    expected_revision?: bigint,
  ): Promise<ElCapitanMappingView>;
}
