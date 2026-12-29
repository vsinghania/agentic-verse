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
