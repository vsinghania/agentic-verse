import type { ElCapitanMapping } from '../el_capitan/el_capitan.types.js';

export interface WorkerRunner {
  /**
   * Runs until shutdown, or until it finds its mapping outdated, and drains assigned work before returning.
   * Rejects with MappingUnavailableError when only this tenant is affected. Any other rejection is a defect.
   */
  run(shutdown_signal: AbortSignal): Promise<void>;
}

export interface TenantWorkerFactory {
  /** Creates a runner for one mapping revision. A runner runs once. */
  createWorker(mapping: ElCapitanMapping): WorkerRunner;
}
