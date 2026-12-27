import type { WorkerRunner } from './worker_runner_interface.js';

/** Runs one worker per tenant mapping. A fatal failure stops every sibling and then the process. */
export class WorkerSupervisor {
  constructor(private readonly workers: readonly WorkerRunner[]) {}

  async run(shutdown_signal: AbortSignal): Promise<void> {
    const sibling_failure = new AbortController();
    const signal = AbortSignal.any([sibling_failure.signal, shutdown_signal]);
    const running = this.workers.map((worker) => this.runWorker(worker, signal, sibling_failure));

    // Every sibling must finish draining before the process closes the database they share.
    const outcomes = await Promise.allSettled(running);
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        throw outcome.reason;
      }
    }
  }

  private async runWorker(
    worker: WorkerRunner,
    signal: AbortSignal,
    sibling_failure: AbortController,
  ): Promise<void> {
    try {
      await worker.run(signal);
    } catch (error) {
      sibling_failure.abort();
      throw error;
    }
  }
}
