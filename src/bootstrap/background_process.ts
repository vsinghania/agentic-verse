import dotenv from 'dotenv';

import { ElCapitanConfig } from '../el_capitan/el_capitan.schemas.js';
import type { TenantMapping } from '../el_capitan/el_capitan.types.js';
import type { AppConfig } from '../platform/config/config.js';
import { Config, InvalidConfigurationError } from '../platform/config/config.js';
import { Database } from '../platform/database/database.js';
import { logger, Logging } from '../platform/logging/logger.js';
import { Tracing } from '../platform/tracing/tracing.js';

export class BackgroundProcess {
  static async start(
    role: 'coordinator' | 'worker',
    run: (database: Database, mappings: TenantMapping[], shutdown_ms: number, signal: AbortSignal, config: AppConfig) => Promise<void>,
  ): Promise<void> {
    dotenv.config({ quiet: true });
    let config;
    let mappings;
    try {
      config = Config.parse(process.env);
      mappings = ElCapitanConfig.parseMappings(process.env, role);
    } catch (error) {
      const { fields, guidance } = error instanceof InvalidConfigurationError ? error : {};
      logger.error({ role, fields, guidance }, 'Background process configuration failed');
      process.exitCode = 1;
      return;
    }
    Logging.configure(config.logging.level);
    const shutdown = new AbortController();
    const shutdown_ms = config.http.shutdown_timeout_ms;
    let timer: NodeJS.Timeout | undefined;
    const startDeadline = () => {
      timer ??= setTimeout(() => {
        logger.fatal({ role, timeout_ms: shutdown_ms }, 'Background process shutdown timed out');
        process.exit(1);
      }, shutdown_ms);
    };
    const stop = () => {
      startDeadline();
      shutdown.abort();
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    let tracing: Tracing | undefined;
    let database: Database | undefined;
    try {
      tracing = Tracing.start(config.tracing);
      database = Database.create(config.database);
      await run(database, mappings, shutdown_ms, shutdown.signal, config);
    } catch (error) {
      if (!shutdown.signal.aborted) {
        process.exitCode = 1;
        logger.error({ role, err: error }, 'Background process failed');
      }
    } finally {
      startDeadline();
      const outcomes = await Promise.allSettled([database?.close(), tracing?.close()]);
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          process.exitCode = 1;
          logger.error({ role, err: outcome.reason }, 'Background process cleanup failed');
        }
      }
      clearTimeout(timer);
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
      logger.info({ role }, 'Background process stopped');
    }
  }
}
