import { BackgroundProcess } from '../bootstrap/background_process.js';
import { logger } from '../platform/logging/logger.js';

await BackgroundProcess.start('coordinator', async (database, mappings, _shutdown_ms, signal) => {
  const { ExecutionRoles } = await import('../bootstrap/execution_roles.js');
  const coordinator = await new ExecutionRoles(database).createCoordinator(mappings, signal);
  logger.info({ tenant_count: mappings.length }, 'Coordinator started');
  await coordinator.run(signal);
});
