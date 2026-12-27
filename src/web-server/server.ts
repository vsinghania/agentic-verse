import dotenv from 'dotenv';

import { Config } from '../platform/config/config.js';
import type { AppConfig } from '../platform/config/config.js';
import { Database } from '../platform/database/database.js';
import { ProcessLifecycle } from '../platform/lifecycle/process_lifecycle.js';
import { Logging } from '../platform/logging/logger.js';
import { Tracing } from '../platform/tracing/tracing.js';
import { HttpListener } from './http_listener.js';

async function main(): Promise<void> {
  let config: AppConfig;
  try {
    dotenv.config({ quiet: true });
    config = Config.parse(process.env);
  } catch (error) {
    ProcessLifecycle.rejectConfiguration('API', error);
    return;
  }
  Logging.configure(config.logging.level);

  const lifecycle = ProcessLifecycle.start('API', config.process.shutdown_timeout_ms);
  let tracing: Tracing | undefined;
  let database: Database | undefined;
  let listener: HttpListener | undefined;
  try {
    // Tracing starts before the instrumented modules load.
    tracing = Tracing.start(config.tracing);
    const { ApiBootstrap } = await import('./api_bootstrap.js');
    database = Database.create(config.database);
    listener = new HttpListener(new ApiBootstrap(database, config).createApp(), config);

    await listener.serve(lifecycle.signal);
  } catch (error) {
    lifecycle.recordFailure(error);
  } finally {
    // Active requests still use the database, so the listener closes first.
    await lifecycle.close([listener], [database, tracing]);
    if (process.connected) {
      process.disconnect?.();
    }
  }
}

await main();
