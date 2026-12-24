import { BackgroundProcess } from '../bootstrap/background_process.js';
import { logger } from '../platform/logging/logger.js';

await BackgroundProcess.start('worker', async (database, mappings, shutdown_ms, signal, config) => {
  const { ExecutionRoles } = await import('../bootstrap/execution_roles.js');
  const roles = new ExecutionRoles(database);
  const runtime = roles.createRuntime(config);
  logger.info({ tenant_count: mappings.length }, 'Worker process started');
  await roles.runWorkers(mappings, runtime, Math.max(1, shutdown_ms - 1000), signal);
});
