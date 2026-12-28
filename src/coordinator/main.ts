import dotenv from 'dotenv';

import { Config } from '../platform/config/config.js';
import type { AppConfig } from '../platform/config/config.js';
import { Database } from '../platform/database/database.js';
import { ProcessLifecycle } from '../platform/lifecycle/process_lifecycle.js';
import { logger, Logging } from '../platform/logging/logger.js';
import { Tracing } from '../platform/tracing/tracing.js';

async function main(): Promise<void> {
  let app_config: AppConfig;
  try {
    dotenv.config({ quiet: true });
    app_config = Config.parse(process.env);
  } catch (error) {
    ProcessLifecycle.rejectConfiguration('Coordinator', error);
    return;
  }
  Logging.configure(app_config.logging.level);

  const process_lifecycle = ProcessLifecycle.start('Coordinator', app_config.process.shutdown_timeout_ms);
  let tracing: Tracing | undefined;
  let database: Database | undefined;
  try {
    // Tracing starts before the instrumented modules load.
    tracing = Tracing.start(app_config.tracing);
    const { CoordinatorBootstrap } = await import('../bootstrap/coordinator_bootstrap.js');
    database = Database.create(app_config.database);
    const coordinator = new CoordinatorBootstrap(database, app_config).createCoordinator();

    logger.info('Coordinator started');
    await coordinator.run(process_lifecycle.signal);
  } catch (error) {
    process_lifecycle.recordFailure(error);
  } finally {
    await process_lifecycle.close([database, tracing]);
  }
}

await main();
