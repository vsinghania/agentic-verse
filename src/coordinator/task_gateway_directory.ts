import type { ElCapitanMapping, ElCapitanMappingEntry } from '../el_capitan/el_capitan.types.js';
import type { ElCapitanMappingLookup } from '../el_capitan/el_capitan_mapping_lookup_interface.js';
import { MappingUnavailableError } from '../el_capitan/mapping_unavailable_error.js';
import { logger } from '../platform/logging/logger.js';
import type { TaskGateway, TaskGatewayFactory } from './task_gateway_interface.js';

const MAX_RETRY_DELAY_MS = 60_000;

interface GatewaySlot {
  entry: ElCapitanMappingEntry;
  gateway: TaskGateway | undefined;
  failure_count: number;
  retry_at_ms: number;
}

/**
 * Holds one gateway per mapping revision for the coordinator. The mapping set is reread on an interval. A gateway is
 * verified on its first use and reused until its revision changes, so polling adds no engine requests of its own.
 */
export class TaskGatewayDirectory {
  private slots = new Map<string, GatewaySlot>();
  private refresh_at_ms = 0;

  constructor(
    private readonly mapping_lookup: ElCapitanMappingLookup,
    private readonly task_gateway_factory: TaskGatewayFactory,
    private readonly refresh_ms: number,
  ) {}

  /** Every tenant with a retained mapping, whether or not it is usable now. */
  get mapped_tenant_ids(): string[] {
    return Array.from(this.slots.keys());
  }

  /** Tenants that may start new remote work, in ID order. */
  get dispatchable_tenant_ids(): string[] {
    return this.selectTenants((entry) => entry.enabled && entry.mapping !== undefined);
  }

  /** Tenants whose existing tasks can be observed. A disabled mapping still settles the runs it already bound. */
  get observable_tenant_ids(): string[] {
    return this.selectTenants((entry) => entry.mapping !== undefined);
  }

  /** Returns true after a refresh. A failed read clears every gateway, because no mapping can be confirmed. */
  async refreshWhenDue(): Promise<boolean> {
    if (performance.now() < this.refresh_at_ms) {
      return false;
    }
    this.refresh_at_ms = performance.now() + this.refresh_ms;
    const previous = this.slots;
    this.slots = new Map();
    for (const entry of await this.mapping_lookup.loadMappings()) {
      this.slots.set(entry.tenant_id, this.createSlot(entry, previous.get(entry.tenant_id)));
    }
    return true;
  }

  /** Returns nothing while the mapping is unknown, unreadable or waiting to be verified again. */
  async findGateway(tenant_id: string, signal: AbortSignal): Promise<TaskGateway | undefined> {
    const slot = this.slots.get(tenant_id);
    if (!slot?.entry.mapping || performance.now() < slot.retry_at_ms) {
      return undefined;
    }
    slot.gateway ??= await this.createGateway(slot, slot.entry.mapping, signal);
    return slot.gateway;
  }

  /** Rereads authority right before new work. A change since the last refresh brings the next refresh forward. */
  async confirmDispatch(tenant_id: string): Promise<boolean> {
    const entry = this.slots.get(tenant_id)?.entry;
    if (!entry?.enabled) {
      return false;
    }
    const authority = await this.mapping_lookup.findAuthority(entry.id);
    if (authority?.mapping_active && authority.tenant && authority.revision === entry.revision) {
      return true;
    }
    this.refresh_at_ms = 0;
    return false;
  }

  private createSlot(entry: ElCapitanMappingEntry, previous: GatewaySlot | undefined): GatewaySlot {
    const is_unchanged = previous?.entry.id === entry.id && previous.entry.revision === entry.revision;
    if (is_unchanged) {
      // The entry can change without a new revision, because it also reflects the local tenant.
      return { ...previous, entry };
    }
    const fields = { mapping_id: entry.id, tenant_id: entry.tenant_id, revision: entry.revision.toString() };
    if (entry.failure) {
      logger.warn({ ...fields, reason: entry.failure }, 'Tenant mapping could not be read');
    } else {
      logger.info({ ...fields, enabled: entry.enabled }, 'Tenant mapping loaded');
    }
    return { entry, gateway: undefined, failure_count: 0, retry_at_ms: 0 };
  }

  private async createGateway(
    slot: GatewaySlot,
    mapping: ElCapitanMapping,
    signal: AbortSignal,
  ): Promise<TaskGateway | undefined> {
    try {
      return await this.task_gateway_factory.createGateway(mapping, signal);
    } catch (error) {
      slot.failure_count++;
      const retry_delay_ms = Math.min(MAX_RETRY_DELAY_MS, this.refresh_ms * 2 ** (slot.failure_count - 1));
      slot.retry_at_ms = performance.now() + retry_delay_ms;
      if (!(error instanceof MappingUnavailableError)) {
        throw error;
      }
      logger.warn({
        mapping_id: mapping.id,
        tenant_id: mapping.tenant_id,
        revision: mapping.revision.toString(),
        reason: error.reason,
        failure_count: slot.failure_count,
        retry_delay_ms,
        err: error,
      }, 'Tenant mapping could not be verified');
      return undefined;
    }
  }

  private selectTenants(is_selected: (entry: ElCapitanMappingEntry) => boolean): string[] {
    const tenant_ids: string[] = [];
    for (const [tenant_id, { entry }] of this.slots) {
      if (is_selected(entry)) {
        tenant_ids.push(tenant_id);
      }
    }
    return tenant_ids.sort();
  }
}
