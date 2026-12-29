import { ConflictError } from '../lib/app_error.js';
import { MAX_ACTIVE_MAPPINGS } from './el_capitan.schemas.js';
import type { ElCapitanMappingSettings } from './el_capitan.types.js';
import { MappingSubscriptions } from './mapping_subscriptions.js';

const MAX_ACTIVE_EXECUTION_SLOTS = 32;

export interface MappingSetMember {
  active: boolean;
  settings: ElCapitanMappingSettings;
}

/**
 * Rules that hold across all mappings. Identities stay unique while a mapping is disabled, because its tasks may still
 * be running. Capacity counts the slots of every subscription of the active mappings, because every worker replica runs
 * all of them. It limits what operators can configure and is not a semaphore shared by running workers.
 */
export class MappingSetPolicy {
  static validate(members: readonly MappingSetMember[]): void {
    const seen = new Set<string>();
    let active_count = 0;
    let active_slots = 0;
    for (const { active, settings } of members) {
      this.claim(seen, 'API key', settings.credentials.api_key);
      this.claim(seen, 'broker user', this.brokerIdentity(settings.broker_url));
      for (const { definition_version_id } of MappingSubscriptions.list(settings)) {
        this.claim(seen, 'definition version', definition_version_id);
      }
      if (active) {
        active_count++;
        active_slots += MappingSubscriptions.countExecutionSlots(settings);
      }
    }
    if (active_count > MAX_ACTIVE_MAPPINGS) {
      throw new ConflictError(`At most ${MAX_ACTIVE_MAPPINGS} El Capitan mappings can be active`);
    }
    if (active_slots > MAX_ACTIVE_EXECUTION_SLOTS) {
      throw new ConflictError(
        `Active El Capitan mappings would use ${active_slots} execution slots. The limit is ${MAX_ACTIVE_EXECUTION_SLOTS}`,
      );
    }
  }

  private static claim(seen: Set<string>, kind: string, value: string): void {
    const key = JSON.stringify([kind, value]);
    if (seen.has(key)) {
      throw new ConflictError(`Two El Capitan mappings use the same ${kind}`);
    }
    seen.add(key);
  }

  private static brokerIdentity(broker_url: string): string {
    const url = new URL(broker_url);
    const port = url.port || (url.protocol === 'amqps:' ? '5671' : '5672');
    return JSON.stringify([url.hostname.toLowerCase(), port, decodeURIComponent(url.username)]);
  }
}
