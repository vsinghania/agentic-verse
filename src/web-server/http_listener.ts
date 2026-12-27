import { once } from 'node:events';
import type { Server } from 'node:http';

import type { Express } from 'express';

import type { AppConfig } from '../platform/config/config.js';
import type { CloseableResource } from '../platform/lifecycle/closeable_interface.js';
import { logger } from '../platform/logging/logger.js';

export class HttpListener implements CloseableResource {
  private server: Server | undefined;

  constructor(private readonly app: Express, private readonly config: AppConfig) {}

  /** Serves until shutdown is requested. Rejects when the listener fails. */
  async serve(shutdown_signal: AbortSignal): Promise<void> {
    if (shutdown_signal.aborted) {
      return;
    }
    const { host, port } = this.config.http;
    const server = this.app.listen(port, host);
    this.server = server;
    // A listener still resolving its host cannot close, so shutdown waits for it to open or fail.
    await once(server, 'listening');
    this.reportAddress(server);
    await this.waitForShutdown(server, shutdown_signal);
  }

  /** Stops accepting connections and waits for active requests. */
  async close(): Promise<void> {
    const server = this.server;
    if (!server?.listening) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }

  forceClose(): void {
    this.server?.closeAllConnections();
  }

  private async waitForShutdown(server: Server, shutdown_signal: AbortSignal): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      server.on('error', reject);
      shutdown_signal.addEventListener('abort', () => resolve(), { once: true });
      if (shutdown_signal.aborted) {
        resolve();
      }
    });
  }

  private reportAddress(server: Server): void {
    const address = server.address();
    if (!address || typeof address !== 'object') {
      return;
    }
    logger.info(
      { host: address.address, port: address.port, environment: this.config.environment },
      'HTTP server started',
    );
    // Spawned process tests receive the actual listener address over Node IPC.
    if (process.connected) {
      process.send?.({ port: address.port }, () => undefined);
    }
  }
}
