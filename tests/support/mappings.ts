import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { MappingDependencies } from '../../src/bootstrap/mapping_dependencies.js';
import { TaskGatewayDirectory } from '../../src/coordinator/task_gateway_directory.js';
import type { TaskGateway } from '../../src/coordinator/task_gateway_interface.js';
import type { ElCapitanMapping, ElCapitanMappingEntry } from '../../src/el_capitan/el_capitan.types.js';
import type { ElCapitanMappingLookup } from '../../src/el_capitan/el_capitan_mapping_lookup_interface.js';
import type { ElCapitanMappingService } from '../../src/el_capitan/el_capitan_mapping_service.js';
import { Config } from '../../src/platform/config/config.js';
import type { Database } from '../../src/platform/database/database.js';

/** The real operator and lookup service over a test database. */
export function createMappingService(database: Database, env: NodeJS.ProcessEnv): ElCapitanMappingService {
  const { tenant_service } = new ControlPlaneDependencies(database);
  return new MappingDependencies(database, Config.parse(env), tenant_service).mapping_service;
}

export function createMapping(tenant_id: string, overrides: Partial<ElCapitanMapping> = {}): ElCapitanMapping {
  return {
    id: `mapping-${tenant_id}`,
    revision: 1n,
    tenant_id,
    el_capitan_tenant_id: `engine-${tenant_id}`,
    definition_version_id: 'definition-v1',
    content_hash: 'a'.repeat(64),
    credentials: { endpoint: 'http://127.0.0.1:1', api_key: 'private-key-marker' },
    broker_url: 'amqp://worker:private-broker-marker@127.0.0.1:1/',
    concurrency_per_subscription: 1,
    ...overrides,
  };
}

/** A mapping source whose stored state a test changes directly. */
export class MappingSource implements ElCapitanMappingLookup {
  private readonly entries = new Map<string, ElCapitanMappingEntry>();
  readonly disabled_tenants = new Set<string>();
  load_count = 0;
  before_load: () => Promise<void> | void = () => undefined;

  set(mapping: ElCapitanMapping, enabled = true): void {
    const { id, tenant_id, revision } = mapping;
    this.entries.set(id, { id, tenant_id, revision, enabled, mapping });
  }

  setUnreadable(mapping: ElCapitanMapping): void {
    const { id, tenant_id, revision } = mapping;
    this.entries.set(id, { id, tenant_id, revision, enabled: true, failure: 'credentials_unavailable' });
  }

  remove(id: string): void {
    this.entries.delete(id);
  }

  async loadMappings() {
    this.load_count++;
    await this.before_load();
    return Array.from(this.entries.values());
  }

  async findAuthority(id: string) {
    const entry = this.entries.get(id);
    if (!entry) {
      return undefined;
    }
    const { tenant_id, revision, enabled } = entry;
    const tenant = this.disabled_tenants.has(tenant_id) ? undefined : { tenant_id, kind: 'customer' as const };
    return { mapping_active: enabled, tenant, revision };
  }
}

export function createGatewayDirectory(tenant_id: string, gateway: TaskGateway): TaskGatewayDirectory {
  const source = new MappingSource();
  source.set(createMapping(tenant_id));
  return new TaskGatewayDirectory(source, { async createGateway() { return gateway; } }, 60_000);
}
