import dotenv from 'dotenv';

import { ElCapitanConfig } from '../el_capitan/el_capitan.schemas.js';
import type { TenantMapping } from '../el_capitan/el_capitan.types.js';
import { Config } from '../platform/config/config.js';
import type { AppConfig } from '../platform/config/config.js';
import { Database } from '../platform/database/database.js';
import { ProcessLifecycle } from '../platform/lifecycle/process_lifecycle.js';
import { logger, Logging } from '../platform/logging/logger.js';
import { Tracing } from '../platform/tracing/tracing.js';

async function main(): Promise<void> {
  let config: AppConfig;
  let mappings: TenantMapping[];
  try {
    dotenv.config({ quiet: true });
    config = Config.parse(process.env);
    mappings = ElCapitanConfig.parseMappings(process.env, 'coordinator');
  } catch (error) {
    ProcessLifecycle.rejectConfiguration('Coordinator', error);
    return;
  }
  Logging.configure(config.logging.level);

  const lifecycle = ProcessLifecycle.start('Coordinator', config.process.shutdown_timeout_ms);
  let tracing: Tracing | undefined;
  let database: Database | undefined;
  try {
    // Tracing starts before the instrumented modules load.
    tracing = Tracing.start(config.tracing);
    const { CoordinatorBootstrap } = await import('../bootstrap/coordinator_bootstrap.js');
    database = Database.create(config.database);
    const coordinator = await new CoordinatorBootstrap(database).createCoordinator(mappings, lifecycle.signal);

    logger.info({ tenant_count: mappings.length }, 'Coordinator started');
    await coordinator.run(lifecycle.signal);
  } catch (error) {
    lifecycle.recordFailure(error);
  } finally {
    await lifecycle.close([database, tracing]);
  }
}

await main();
