export interface WorkerRunner {
  /** Runs until shutdown and drains assigned work before returning. Rejects on a fatal failure. */
  run(shutdown_signal: AbortSignal): Promise<void>;
}
