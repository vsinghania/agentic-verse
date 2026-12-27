import { InvalidConfigurationError } from '../config/config.js';
import { logger } from '../logging/logger.js';
import type { CloseableResource } from './closeable_interface.js';

/** Resources that close together. An entry is undefined when startup failed before creating it. */
type CloseStage = readonly (CloseableResource | undefined)[];

/** Owns the signals, cancellation, shutdown deadline and cleanup of one process. */
export class ProcessLifecycle {
  private readonly shutdown = new AbortController();
  private deadline: NodeJS.Timeout | undefined;
  private closing: CloseStage = [];

  private constructor(private readonly process_name: string, private readonly shutdown_timeout_ms: number) {}

  static start(process_name: string, shutdown_timeout_ms: number): ProcessLifecycle {
    const lifecycle = new ProcessLifecycle(process_name, shutdown_timeout_ms);
    process.on('SIGTERM', lifecycle.handleSignal);
    process.on('SIGINT', lifecycle.handleSignal);
    return lifecycle;
  }

  /** Reports field names only, because a rejected setting can hold a secret. */
  static rejectConfiguration(process_name: string, error: unknown): void {
    process.exitCode = 1;
    if (error instanceof InvalidConfigurationError) {
      logger.error({ fields: error.fields, guidance: error.guidance }, `${process_name} configuration failed`);
      return;
    }
    logger.error({ err: error }, `${process_name} configuration failed`);
  }

  get signal(): AbortSignal {
    return this.shutdown.signal;
  }

  /** Only the shutdown reason itself counts as a normal stop. Other errors fail the process, even during shutdown. */
  recordFailure(error: unknown): void {
    if (this.signal.aborted && error === this.signal.reason) {
      return;
    }
    process.exitCode = 1;
    logger.error({ err: error }, `${this.process_name} process failed`);
  }

  /** Closes the stages in order. A failed close never prevents a later one. */
  async close(...stages: CloseStage[]): Promise<void> {
    this.startDeadline();
    try {
      for (const stage of stages) {
        this.closing = stage;
        await this.closeStage(stage);
      }
    } finally {
      clearTimeout(this.deadline);
      process.off('SIGTERM', this.handleSignal);
      process.off('SIGINT', this.handleSignal);
    }
    logger.info(`${this.process_name} process stopped`);
  }

  private readonly handleSignal = (signal: NodeJS.Signals): void => {
    if (this.signal.aborted) {
      return;
    }
    logger.info({ signal }, 'Shutdown signal received');
    this.startDeadline();
    this.shutdown.abort();
  };

  private startDeadline(): void {
    this.deadline ??= setTimeout(() => this.forceExit(), this.shutdown_timeout_ms);
  }

  private async closeStage(stage: CloseStage): Promise<void> {
    const outcomes = await Promise.allSettled(stage.map(async (resource) => resource?.close()));
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        process.exitCode = 1;
        logger.error({ err: outcome.reason }, `${this.process_name} cleanup failed`);
      }
    }
  }

  private forceExit(): void {
    logger.fatal({ timeout_ms: this.shutdown_timeout_ms }, `${this.process_name} shutdown timed out`);
    for (const resource of this.closing) {
      resource?.forceClose?.();
    }
    process.exit(1);
  }
}
