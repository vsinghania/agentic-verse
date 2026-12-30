import { isDeepStrictEqual } from 'node:util';

import { ConflictError, NotFoundError, ServiceUnavailableError } from '../lib/app_error.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import { Id } from '../lib/id.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { TenantIdentityLookup } from '../tenant/tenant_identity_interface.js';
import type { TenantMappingRecord, TenantMappingStatus } from '../tenant_mapping/tenant_mapping.types.js';
import type { TenantMappingServiceInterface } from '../tenant_mapping/tenant_mapping_service_interface.js';
import { ElCapitanMappingCodec } from './el_capitan.schemas.js';
import type { StoredMappingConfiguration } from './el_capitan.schemas.js';
import type {
  ElCapitanMappingEntry, ElCapitanMappingSettings, ElCapitanMappingView, MappingCredentialsInput, MappingFailure,
  MappingUpdateInput, SessionDefinition,
} from './el_capitan.types.js';
import type { ElCapitanMappingLookup } from './el_capitan_mapping_lookup_interface.js';
import type { ElCapitanMappingServiceInterface } from './el_capitan_mapping_service_interface.js';
import type { ElCapitanMappingStorage, ElCapitanTenantGateway } from './el_capitan_provisioning_interface.js';
import type { EndpointPolicy } from './endpoint_policy.js';
import { MappingBroker } from './mapping_broker.js';
import { MappingSetPolicy } from './mapping_set_policy.js';
import type { MappingSetMember } from './mapping_set_policy.js';
import type { MappingTransport } from './mapping_transport.js';
import type { MappingVerifierInterface } from './mapping_verifier_interface.js';

const PRODUCT = 'el_capitan';

type DecodedMapping = { settings: ElCapitanMappingSettings } | { failure: MappingFailure };

/** A verified change to one revision. It commits only if that revision is still current. */
interface MappingChange {
  record: TenantMappingRecord;
  settings: ElCapitanMappingSettings;
  status: TenantMappingStatus;
}

/**
 * Owns El Capitan mappings for operators and for the execution roles. The engine confirms a change before its
 * transaction starts. The transaction then checks the whole set and the revision again, under the product lock.
 */
export class ElCapitanMappingService implements
  ElCapitanMappingServiceInterface, ElCapitanMappingLookup, ElCapitanMappingStorage {
  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly tenant_mapping_service: TenantMappingServiceInterface,
    private readonly tenant_identity_lookup: TenantIdentityLookup,
    private readonly mapping_verifier: MappingVerifierInterface,
    private readonly mapping_transport: MappingTransport,
    private readonly tenant_gateway: ElCapitanTenantGateway,
    private readonly endpoint_policy: EndpointPolicy,
  ) {}

  async loadMappings(): Promise<ElCapitanMappingEntry[]> {
    const records = await this.tenant_mapping_service.listMappings(PRODUCT);
    return records.map((record) => this.toEntry(record));
  }

  findAuthority(id: string) {
    return this.tenant_mapping_service.findAuthority(PRODUCT, id);
  }

  async listMappings() {
    const records = await this.tenant_mapping_service.listMappings(PRODUCT);
    return records.map((record) => this.toView(record));
  }

  async findTenantMapping(tenant_id: string) {
    return (await this.listMappings()).find((mapping) => mapping.tenant_id === tenant_id);
  }

  @Transactional((service: ElCapitanMappingService) => service.transactions)
  async storeVerified(settings: ElCapitanMappingSettings) {
    const [record] = await this.commitImport([settings]);
    if (!record) {
      throw new Error('Tenant mapping creation returned no mapping');
    }
    return this.toView(record);
  }

  async importMappings(settings: ElCapitanMappingSettings[], signal: AbortSignal) {
    for (const entry of settings) {
      this.requireTransport(entry);
      await this.requireCustomerTenant(entry.tenant_id);
    }
    for (const entry of settings) {
      await this.mapping_verifier.verifyMapping(entry, signal);
    }
    const records = await this.commitImport(settings);
    return records.map((record) => this.toView(record));
  }

  async enableMapping(id: string, signal: AbortSignal, expected_revision?: bigint) {
    const record = await this.requireRecord(id, expected_revision);
    if (record.status === 'active') {
      return this.toView(record);
    }
    return this.applyVerified({ record, settings: this.requireSettings(record), status: 'active' }, signal);
  }

  async disableMapping(id: string, expected_revision?: bigint) {
    const record = await this.requireRecord(id, expected_revision);
    if (record.status === 'disabled') {
      return this.toView(record);
    }
    // Disabling must work while the engine or the encryption key is unavailable, so it checks nothing else.
    return this.toView(await this.tenant_mapping_service.updateMapping(record, { status: 'disabled' }));
  }

  async refreshCredentials(
    id: string,
    replacement_api_key: string | undefined,
    signal: AbortSignal,
    expected_revision?: bigint,
  ) {
    const record = await this.requireRecord(id, expected_revision);
    // The endpoint can have left the allowlist since it was stored, or come from the CLI, which does not use the list.
    const { endpoint } = this.requireConfiguration(record);
    this.endpoint_policy.requireAllowed(endpoint);
    // A replacement key also repairs a mapping whose stored credentials cannot be read.
    const api_key = replacement_api_key ?? this.requireSettings(record).credentials.api_key;
    const { broker_url } = await this.tenant_gateway.discoverTenant({ endpoint, api_key }, signal, record.target_tenant_id);
    const settings = this.combine(record, { api_key, broker_url });
    return this.applyVerified({ record, settings, status: record.status }, signal);
  }

  async rotateCredentials(
    id: string,
    credentials: MappingCredentialsInput,
    signal: AbortSignal,
    expected_revision?: bigint,
  ) {
    const record = await this.requireRecord(id, expected_revision);
    MappingBroker.requireTenant(credentials.broker_url, record.target_tenant_id);
    // The previous credentials may be unreadable, so only the configuration is needed here.
    return this.applyVerified({ record, settings: this.combine(record, credentials), status: record.status }, signal);
  }

  async updateMapping(id: string, update: MappingUpdateInput, signal: AbortSignal, expected_revision?: bigint) {
    const record = await this.requireRecord(id, expected_revision);
    const settings = this.requireSettings(record);
    this.requireCompatibleSession(settings.session_definition, update.session_definition);
    return this.applyVerified({
      record,
      status: record.status,
      settings: {
        ...settings,
        concurrency_per_subscription: update.concurrency_per_subscription ?? settings.concurrency_per_subscription,
        session_definition: update.session_definition ?? settings.session_definition,
      },
    }, signal);
  }

  private async applyVerified(change: MappingChange, signal: AbortSignal): Promise<ElCapitanMappingView> {
    this.requireTransport(change.settings);
    await this.mapping_verifier.verifyMapping(change.settings, signal);
    return this.toView(await this.commitChange(change));
  }

  @Transactional((service: ElCapitanMappingService) => service.transactions)
  private async commitChange({ record, settings, status }: MappingChange): Promise<TenantMappingRecord> {
    await this.tenant_mapping_service.lockProduct(PRODUCT);
    const records = await this.tenant_mapping_service.listMappings(PRODUCT);
    const current = records.find((candidate) => candidate.id === record.id);
    if (current?.revision !== record.revision) {
      throw new ConflictError('The tenant mapping changed. List it and try again');
    }
    const others = records.filter((other) => other.id !== record.id);
    MappingSetPolicy.validate([...this.requireMembers(others), { active: status === 'active', settings }]);

    const stored = this.decode(record);
    if (status === record.status && 'settings' in stored && this.isSame(stored.settings, settings)) {
      return record;
    }
    return this.tenant_mapping_service.updateMapping(record, {
      status,
      configuration: ElCapitanMappingCodec.encodeConfiguration(settings),
      credentials: {
        endpoint: settings.credentials.endpoint,
        value: ElCapitanMappingCodec.encodeCredentials(settings),
      },
    });
  }

  @Transactional((service: ElCapitanMappingService) => service.transactions)
  private async commitImport(settings: ElCapitanMappingSettings[]): Promise<TenantMappingRecord[]> {
    await this.tenant_mapping_service.lockProduct(PRODUCT);
    const existing = await this.tenant_mapping_service.listMappings(PRODUCT);
    const results: TenantMappingRecord[] = [];
    const created: ElCapitanMappingSettings[] = [];
    for (const entry of settings) {
      await this.requireCustomerTenant(entry.tenant_id);
      const stored = this.findStored(existing, entry);
      if (stored) {
        results.push(stored);
      } else {
        created.push(entry);
      }
    }
    MappingSetPolicy.validate([
      ...this.requireMembers(existing),
      ...created.map((entry) => ({ active: true, settings: entry })),
    ]);

    for (const entry of created) {
      results.push(await this.tenant_mapping_service.createMapping({
        id: Id.generate(),
        tenant_id: entry.tenant_id,
        target_product: PRODUCT,
        target_tenant_id: entry.el_capitan_tenant_id,
        endpoint: entry.credentials.endpoint,
        configuration: ElCapitanMappingCodec.encodeConfiguration(entry),
        credentials: ElCapitanMappingCodec.encodeCredentials(entry),
      }));
    }
    return results;
  }

  /** Finds the mapping that already holds either tenant. Any difference is a conflict, never an implicit update. */
  private findStored(
    existing: readonly TenantMappingRecord[],
    entry: ElCapitanMappingSettings,
  ): TenantMappingRecord | undefined {
    const stored = existing.find((record) =>
      record.tenant_id === entry.tenant_id || record.target_tenant_id === entry.el_capitan_tenant_id
    );
    if (stored) {
      const decoded = this.decode(stored);
      if (!('settings' in decoded) || !this.isSame(decoded.settings, entry)) {
        throw new ConflictError('The local or El Capitan tenant already has a different mapping');
      }
    }
    return stored;
  }

  private requireMembers(records: readonly TenantMappingRecord[]): MappingSetMember[] {
    return records.map((record) => ({ active: record.status === 'active', settings: this.requireSettings(record) }));
  }

  private requireSettings(record: TenantMappingRecord): ElCapitanMappingSettings {
    const decoded = this.decode(record);
    if ('failure' in decoded) {
      // Uniqueness cannot be proven without every mapping, so an unreadable one stops the change.
      throw new ServiceUnavailableError(`Tenant mapping ${record.id} cannot be read (${decoded.failure})`);
    }
    return decoded.settings;
  }

  private async requireRecord(id: string, expected_revision: bigint | undefined): Promise<TenantMappingRecord> {
    const records = await this.tenant_mapping_service.listMappings(PRODUCT);
    const record = records.find((candidate) => candidate.id === id);
    if (!record) {
      throw new NotFoundError('Tenant mapping not found');
    }
    if (expected_revision !== undefined && record.revision !== expected_revision) {
      throw new ConflictError('The tenant mapping changed. List it and try again');
    }
    return record;
  }

  private async requireCustomerTenant(tenant_id: string): Promise<void> {
    const tenant = await this.tenant_identity_lookup.findActiveTenant(tenant_id);
    if (tenant?.kind !== 'customer') {
      throw new ConflictError('Only an active customer tenant can be mapped');
    }
  }

  // Bound tasks keep the definition version they started with, so a mapping can add v2 but never replace it.
  private requireCompatibleSession(stored: SessionDefinition | undefined, update: SessionDefinition | undefined): void {
    const replaced = stored && update && (stored.definition_version_id !== update.definition_version_id ||
      stored.content_hash !== update.content_hash);
    if (replaced) {
      throw new ConflictError('The session definition of a mapping cannot be replaced');
    }
  }

  private requireConfiguration(record: TenantMappingRecord): StoredMappingConfiguration {
    const configuration = ElCapitanMappingCodec.decodeConfiguration(record.configuration);
    if (!configuration) {
      throw new ServiceUnavailableError(`Tenant mapping ${record.id} cannot be read (configuration_invalid)`);
    }
    return configuration;
  }

  private combine(record: TenantMappingRecord, credentials: MappingCredentialsInput): ElCapitanMappingSettings {
    const { endpoint, ...settings } = this.requireConfiguration(record);
    return {
      ...settings,
      tenant_id: record.tenant_id,
      el_capitan_tenant_id: record.target_tenant_id,
      credentials: { endpoint, api_key: credentials.api_key },
      broker_url: credentials.broker_url,
    };
  }

  /** Reads what is stored, for the rules of the whole set. It does not decide whether the mapping may connect. */
  private decode(record: TenantMappingRecord): DecodedMapping {
    const configuration = ElCapitanMappingCodec.decodeConfiguration(record.configuration);
    if (!configuration) {
      return { failure: 'configuration_invalid' };
    }
    const credentials = this.openCredentials(record, configuration.endpoint);
    return credentials ? { settings: this.combine(record, credentials) } : { failure: 'credentials_unavailable' };
  }

  /** A mapping stored under the opt-in must not keep sending credentials after the deployment withdraws it. */
  private decodeForUse(record: TenantMappingRecord): DecodedMapping {
    const decoded = this.decode(record);
    if ('failure' in decoded) {
      return decoded;
    }
    const { credentials, broker_url } = decoded.settings;
    return this.mapping_transport.isAllowed({ endpoint: credentials.endpoint, broker_url })
      ? decoded
      : { failure: 'transport_not_allowed' };
  }

  private requireTransport({ credentials, broker_url }: ElCapitanMappingSettings): void {
    this.mapping_transport.requireAllowed({ endpoint: credentials.endpoint, broker_url });
  }

  private openCredentials(record: TenantMappingRecord, endpoint: string): MappingCredentialsInput | undefined {
    try {
      return ElCapitanMappingCodec.decodeCredentials(this.tenant_mapping_service.openCredentials(record, endpoint));
    } catch (error) {
      if (error instanceof ServiceUnavailableError) {
        return undefined;
      }
      throw error;
    }
  }

  private isSame(first: ElCapitanMappingSettings, second: ElCapitanMappingSettings): boolean {
    return isDeepStrictEqual(this.comparable(first), this.comparable(second));
  }

  private comparable(settings: ElCapitanMappingSettings) {
    return [
      settings.tenant_id,
      settings.el_capitan_tenant_id,
      ElCapitanMappingCodec.encodeConfiguration(settings),
      ElCapitanMappingCodec.encodeCredentials(settings),
    ];
  }

  private toEntry(record: TenantMappingRecord): ElCapitanMappingEntry {
    const { id, tenant_id, revision } = record;
    const state = { id, tenant_id, revision, enabled: record.status === 'active' && record.tenant_ready };
    const decoded = this.decodeForUse(record);
    return 'failure' in decoded
      ? { ...state, failure: decoded.failure }
      : { ...state, mapping: { ...decoded.settings, id, revision } };
  }

  private toView(record: TenantMappingRecord): ElCapitanMappingView {
    return {
      id: record.id,
      tenant_id: record.tenant_id,
      el_capitan_tenant_id: record.target_tenant_id,
      status: record.status,
      revision: record.revision.toString(),
      configuration: ElCapitanMappingCodec.decodeConfiguration(record.configuration) ?? null,
      encryption_key_id: record.encryption_key_id,
      created_at: record.created_at,
      updated_at: record.updated_at,
    };
  }
}
