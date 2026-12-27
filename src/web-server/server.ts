import type { Server as HttpServer } from 'node:http';

import dotenv from 'dotenv';

import { Config, InvalidConfigurationError } from '../platform/config/config.js';
import type { AppConfig } from '../platform/config/config.js';
import { Database } from '../platform/database/database.js';
import { logger, Logging } from '../platform/logging/logger.js';
import { Tracing } from '../platform/tracing/tracing.js';

class Server {
  private server: HttpServer | undefined;
  private database: Database | undefined;
  private tracing: Tracing | undefined;
  private stopping = false;

  constructor(private readonly config: AppConfig) {}

  async start(): Promise<void> {
    try {
      this.tracing = Tracing.start(this.config.tracing);
      const { ApiBootstrap } = await import('./api_bootstrap.js');
      this.database = Database.create(this.config.database);
      const app = new ApiBootstrap(this.database, this.config).createApp();
      const { host, port } = this.config.http;
      this.server = app.listen(port, host);
      this.server.once('listening', this.handleListening);
      this.server.on('error', this.handleServerError);
      process.on('SIGINT', this.handleSignal);
      process.on('SIGTERM', this.handleSignal);
    } catch (error) {
      this.handleServerError(error);
    }
  }

  private readonly handleListening = (): void => {
    const address = this.server?.address();
    if (address && typeof address === 'object') {
      logger.info(
        { host: address.address, port: address.port, environment: this.config.environment },
        'HTTP server started',
      );
      // Spawned process tests receive the actual listener address over Node IPC.
      if (process.connected) {
        process.send?.({ port: address.port }, () => undefined);
      }
    }
  };

  private readonly handleSignal = (signal: NodeJS.Signals): void => {
    if (!this.stopping) {
      logger.info({ signal }, 'Shutdown signal received');
      void this.shutdown();
    }
  };

  private readonly handleServerError = (error: unknown): void => {
    process.exitCode = 1;
    logger.error({ err: error }, 'HTTP server failed');
    if (!this.stopping) {
      void this.shutdown();
    }
  };

  private async shutdown(): Promise<void> {
    this.stopping = true;
    const timer = setTimeout(() => this.forceExit(), this.config.http.shutdown_timeout_ms);

    try {
      try {
        await this.closeHttpServer();
      } finally {
        const outcomes = await Promise.allSettled([this.database?.close(), this.tracing?.close()]);
        for (const outcome of outcomes) {
          if (outcome.status === 'rejected') {
            throw outcome.reason;
          }
        }
      }
      logger.info('API process stopped');
    } catch (error) {
      process.exitCode = 1;
      logger.error({ err: error }, 'API shutdown failed');
    } finally {
      clearTimeout(timer);
      process.off('SIGINT', this.handleSignal);
      process.off('SIGTERM', this.handleSignal);
      if (process.connected) {
        process.disconnect?.();
      }
    }
  }

  private async closeHttpServer(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error && (!('code' in error) || error.code !== 'ERR_SERVER_NOT_RUNNING')) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  private forceExit(): never {
    logger.fatal({ timeout_ms: this.config.http.shutdown_timeout_ms }, 'API shutdown timed out');
    this.server?.closeAllConnections();
    process.exit(1);
  }
}

async function main(): Promise<void> {
  let config: AppConfig;
  try {
    dotenv.config({ quiet: true });
    config = Config.parse(process.env);
  } catch (error) {
    if (error instanceof InvalidConfigurationError) {
      logger.error({ fields: error.fields, guidance: error.guidance }, 'API configuration failed');
    } else {
      logger.error({ err: error }, 'API configuration failed');
    }
    process.exitCode = 1;
    return;
  }

  Logging.configure(config.logging.level);
  await new Server(config).start();
}

await main();
