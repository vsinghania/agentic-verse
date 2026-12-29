import type { ElCapitanMappingSettings } from './el_capitan.types.js';

/** One pinned execute definition. The worker subscribes to each separately, with its own execution slots. */
export interface MappingSubscription {
  version: 1n | 2n;
  definition_version_id: string;
  content_hash: string;
}

/**
 * The only place that decides what a mapping subscribes to. Worker registration and capacity rules both use it, so the
 * counted slots always match the slots a worker opens.
 */
export class MappingSubscriptions {
  static list(settings: ElCapitanMappingSettings): MappingSubscription[] {
    const { definition_version_id, content_hash, session_definition } = settings;
    const subscriptions: MappingSubscription[] = [{ version: 1n, definition_version_id, content_hash }];
    if (session_definition) {
      subscriptions.push({
        version: 2n,
        definition_version_id: session_definition.definition_version_id,
        content_hash: session_definition.content_hash,
      });
    }
    return subscriptions;
  }

  /** The most tasks one worker process can execute at once for this mapping. */
  static countExecutionSlots(settings: ElCapitanMappingSettings): number {
    return this.list(settings).length * settings.concurrency_per_subscription;
  }
}
