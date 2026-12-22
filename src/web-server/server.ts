import { createServer } from 'node:http';
import type { Server } from 'node:http';

import dotenv from 'dotenv';
import type { Logger } from 'pino';

import { Config, InvalidConfigurationError } from '../platform/config/config.js';
import { Database } from '../platform/database/database.js';
import { Logging } from '../platform/logging/logger.js';
import { App } from './app.js';
import { ControlPlane } from './control_plane.js';

class ApiProcess {
  private readonly server: Server;
  private stopping = false;

  constructor(
    private readonly config: Config,
    private readonly database: Database,
    private readonly logger: Logger,
  ) {
    this.server = createServer(App.create(database, logger, ControlPlane.createRouter(database, config)));
  }

  start(): void {
    process.on('SIGINT', this.handleSignal);
    process.on('SIGTERM', this.handleSignal);
    this.server.on('error', (error) => this.handleServerError(error));

    try {
      this.server.listen(this.config.port, this.config.host, () => this.logListening());
    } catch (error) {
      this.handleServerError(error);
    }
  }

  private logListening(): void {
    const address = this.server.address();
    if (address !== null && typeof address === 'object') {
      this.logger.info(
        { host: address.address, port: address.port, environment: this.config.environment },
        'HTTP server started',
      );
    }
  }

  private readonly handleSignal = (signal: NodeJS.Signals): void => {
    if (this.stopping) {
      return;
    }
    this.logger.info({ signal }, 'Shutdown signal received');
    void this.shutdown();
  };

  private handleServerError(error: unknown): void {
    process.exitCode = 1;
    this.logger.error({ err: error }, 'HTTP server failed');

    if (!this.stopping) {
      void this.shutdown();
    }
  }

  private async shutdown(): Promise<void> {
    this.stopping = true;
    const timer = setTimeout(() => this.forceExit(), this.config.shutdown_timeout_ms);

    try {
      try {
        await this.closeHttpServer();
      } finally {
        await this.database.close();
      }

      this.logger.info('API process stopped');
    } catch (error) {
      process.exitCode = 1;
      this.logger.error({ err: error }, 'API shutdown failed');
    } finally {
      clearTimeout(timer);
      process.off('SIGINT', this.handleSignal);
      process.off('SIGTERM', this.handleSignal);
    }
  }

  private closeHttpServer(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close((error) => {
        if (error && (!('code' in error) || error.code !== 'ERR_SERVER_NOT_RUNNING')) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  private forceExit(): never {
    this.logger.fatal({ timeout_ms: this.config.shutdown_timeout_ms }, 'API shutdown timed out');
    this.server.closeAllConnections();
    process.exit(1);
  }
}

function main(): void {
  let config: Config;
  try {
    dotenv.config({ quiet: true });
    config = Config.parse(process.env);
  } catch (error) {
    const logger = Logging.createLogger('error');
    if (error instanceof InvalidConfigurationError) {
      logger.error({ fields: error.fields }, 'API configuration failed');
    } else {
      logger.error({ err: error }, 'API configuration failed');
    }
    process.exitCode = 1;
    return;
  }

  const logger = Logging.createLogger(config.log_level);
  const database = Database.create(config.database, logger);
  new ApiProcess(config, database, logger).start();
}

main();
