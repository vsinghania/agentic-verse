import { setTimeout as delay } from 'node:timers/promises';

import type { ElCapitanMapping, ElCapitanMappingEntry } from '../el_capitan/el_capitan.types.js';
import type { ElCapitanMappingLookup } from '../el_capitan/el_capitan_mapping_lookup_interface.js';
import { MappingUnavailableError } from '../el_capitan/mapping_unavailable_error.js';
import { DatabaseUnavailableError } from '../lib/app_error.js';
import { logger } from '../platform/logging/logger.js';
import type { TenantWorkerFactory } from './worker_runner_interface.js';

const MAX_RETRY_DELAY_MS = 60_000;

interface SupervisedWorker {
  revision: bigint;
  retirement_controller: AbortController;
  /** Never rejects, so every worker is awaited exactly once before the process closes what they share. */
  completion: Promise<void>;
}

interface UnavailableMapping {
  revision: bigint;
  failure_count: number;
  retry_at_ms: number;
}

/**
 * Keeps one local worker running for each enabled mapping revision. A mapping's next worker starts only after its
 * previous one has drained. One unavailable tenant is retried alone. A defect stops every worker and then the process.
 */
export class WorkerSupervisor {
  private readonly workers = new Map<string, SupervisedWorker>();
  private readonly unavailable = new Map<string, UnavailableMapping>();
  private defect: { error: unknown } | undefined;
  private readonly shutdown_controller = new AbortController();
  private wake_controller = new AbortController();

  constructor(
    private readonly mapping_lookup: ElCapitanMappingLookup,
    private readonly worker_factory: TenantWorkerFactory,
    private readonly refresh_ms: number,
  ) {}

  async run(shutdown_signal: AbortSignal): Promise<void> {
    const wake = () => this.wake_controller.abort();
    shutdown_signal.addEventListener('abort', wake, { once: true });
    try {
      while (!shutdown_signal.aborted && !this.defect) {
        await this.refresh(shutdown_signal);
        await this.waitForNextRefresh(shutdown_signal);
      }
    } finally {
      shutdown_signal.removeEventListener('abort', wake);
      // A defect also ends the process, so both cases limit the drain.
      this.shutdown_controller.abort();
      await Promise.all(Array.from(this.workers.values(), (worker) => worker.completion));
    }
    if (this.defect) {
      throw this.defect.error;
    }
  }

  private async refresh(shutdown_signal: AbortSignal): Promise<void> {
    const entries = await this.loadMappings();
    // Shutdown may begin while the read is in flight, and nothing may start after it.
    if (!entries || shutdown_signal.aborted) {
      return;
    }

    const runnable = this.selectRunnable(entries);
    for (const [id, worker] of this.workers) {
      if (runnable.get(id)?.revision !== worker.revision) {
        worker.retirement_controller.abort();
      }
    }
    for (const mapping of runnable.values()) {
      if (!this.workers.has(mapping.id) && this.isRetryDue(mapping)) {
        this.startWorker(mapping);
      }
    }
  }

  /** An unreadable set proves nothing about a mapping, so workers stop taking work until it can be read again. */
  private async loadMappings(): Promise<ElCapitanMappingEntry[] | undefined> {
    try {
      return await this.mapping_lookup.loadMappings();
    } catch (error) {
      if (!(error instanceof DatabaseUnavailableError)) {
        throw error;
      }
      logger.warn({ worker_count: this.workers.size, err: error }, 'Tenant mappings were unavailable and workers stopped');
      this.retireWorkers();
      return undefined;
    }
  }

  private selectRunnable(entries: readonly ElCapitanMappingEntry[]): Map<string, ElCapitanMapping> {
    const runnable = new Map<string, ElCapitanMapping>();
    const enabled_ids = new Set<string>();
    for (const entry of entries) {
      if (!entry.enabled) {
        continue;
      }
      enabled_ids.add(entry.id);
      if (entry.mapping) {
        runnable.set(entry.id, entry.mapping);
      } else {
        this.reportUnreadable(entry);
      }
    }
    for (const id of this.unavailable.keys()) {
      if (!enabled_ids.has(id)) {
        this.unavailable.delete(id);
      }
    }
    return runnable;
  }

  // Only a new revision or a restart can make a stored mapping readable, so each revision is reported once.
  private reportUnreadable(entry: ElCapitanMappingEntry): void {
    if (this.unavailable.get(entry.id)?.revision === entry.revision) {
      return;
    }
    this.unavailable.set(entry.id, { revision: entry.revision, failure_count: 1, retry_at_ms: Infinity });
    logger.warn({ ...this.logFields(entry), reason: entry.failure }, 'Tenant mapping could not be read');
  }

  private isRetryDue(mapping: ElCapitanMapping): boolean {
    const unavailable = this.unavailable.get(mapping.id);
    return unavailable?.revision !== mapping.revision || performance.now() >= unavailable.retry_at_ms;
  }

  private startWorker(mapping: ElCapitanMapping): void {
    const retirement_controller = new AbortController();
    const completion = this.superviseWorker(mapping, retirement_controller.signal);
    this.workers.set(mapping.id, { revision: mapping.revision, retirement_controller, completion });
  }

  private async superviseWorker(mapping: ElCapitanMapping, retirement_signal: AbortSignal): Promise<void> {
    const started_at = performance.now();
    logger.info(this.logFields(mapping), 'Tenant worker started');
    try {
      await this.worker_factory.createWorker(mapping).run(this.shutdown_controller.signal, retirement_signal);
      // A newer revision may already have its own record.
      if (this.unavailable.get(mapping.id)?.revision === mapping.revision) {
        this.unavailable.delete(mapping.id);
      }
      logger.info(this.logFields(mapping), 'Tenant worker stopped');
    } catch (error) {
      this.recordFailure(mapping, error, performance.now() - started_at);
    }
    // The caller registers this worker synchronously, so its removal always follows that.
    await Promise.resolve();
    this.workers.delete(mapping.id);
    if (retirement_signal.aborted || this.defect) {
      this.wake_controller.abort();
    }
  }

  private recordFailure(mapping: ElCapitanMapping, error: unknown, duration_ms: number): void {
    if (!(error instanceof MappingUnavailableError)) {
      this.defect ??= { error };
      return;
    }
    const previous = this.unavailable.get(mapping.id);
    const is_repeated = previous?.revision === mapping.revision && duration_ms < MAX_RETRY_DELAY_MS;
    const failure_count = is_repeated ? previous.failure_count + 1 : 1;
    const retry_delay_ms = Math.min(MAX_RETRY_DELAY_MS, this.refresh_ms * 2 ** (failure_count - 1));
    this.unavailable.set(mapping.id, {
      revision: mapping.revision,
      failure_count,
      retry_at_ms: performance.now() + retry_delay_ms,
    });
    logger.warn({
      ...this.logFields(mapping),
      reason: error.reason,
      failure_count,
      retry_delay_ms,
      err: error,
    }, 'Tenant worker was unavailable');
  }

  private retireWorkers(): void {
    for (const worker of this.workers.values()) {
      worker.retirement_controller.abort();
    }
  }

  /** Waits for the refresh interval. Shutdown, a defect or a drained worker ends the wait early. */
  private async waitForNextRefresh(shutdown_signal: AbortSignal): Promise<void> {
    const wake_signal = this.wake_controller.signal;
    try {
      await delay(this.refresh_ms, undefined, { signal: wake_signal });
    } catch (error) {
      if (!wake_signal.aborted) {
        throw error;
      }
    }
    if (wake_signal.aborted && !shutdown_signal.aborted) {
      this.wake_controller = new AbortController();
    }
  }

  private logFields(mapping: Pick<ElCapitanMappingEntry, 'id' | 'tenant_id' | 'revision'>) {
    return { mapping_id: mapping.id, tenant_id: mapping.tenant_id, revision: mapping.revision.toString() };
  }
}
