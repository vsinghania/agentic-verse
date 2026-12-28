import type { ElCapitanMapping } from '../el_capitan/el_capitan.types.js';

export interface WorkerRunner {
  /**
   * Runs until either signal, or until it finds its mapping outdated, and drains assigned work before returning.
   * Retirement lets assigned work finish. Shutdown gives it only the time that the process has left.
   * Rejects with MappingUnavailableError when only this tenant is affected. Any other rejection is a defect.
   */
  run(shutdown_signal: AbortSignal, retirement_signal: AbortSignal): Promise<void>;
}

export interface TenantWorkerFactory {
  /** Creates a runner for one mapping revision. A runner runs once. */
  createWorker(mapping: ElCapitanMapping): WorkerRunner;
}
