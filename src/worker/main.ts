import { BackgroundProcess } from '../bootstrap/background_process.js';
import { logger } from '../platform/logging/logger.js';

await BackgroundProcess.start('worker', async (database, mappings, shutdown_ms, signal) => {
  const { ExecutionRoles } = await import('../bootstrap/execution_roles.js');
  const { UnavailableRuntime } = await import('../runtime/adapters/unavailable_runtime.js');
  logger.info({ tenant_count: mappings.length }, 'Worker process started');
  await new ExecutionRoles(database).runWorkers(mappings, new UnavailableRuntime(), Math.max(1, shutdown_ms - 1000), signal);
});
