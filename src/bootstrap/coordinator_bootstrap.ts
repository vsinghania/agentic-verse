import { Coordinator } from '../coordinator/coordinator.js';
import type { TaskGateway } from '../coordinator/task_gateway_interface.js';
import { ElCapitanClient } from '../el_capitan/adapters/el_capitan_client.js';
import { ElCapitanDispatch } from '../el_capitan/adapters/el_capitan_dispatch.js';
import { AgentRunTaskDefinition } from '../el_capitan/adapters/agent_run_task_definition.js';
import type { TenantMapping } from '../el_capitan/el_capitan.types.js';
import type { Database } from '../platform/database/database.js';
import { ControlPlaneDependencies } from './control_plane_dependencies.js';
import { RunDependencies } from './run_dependencies.js';

export class CoordinatorBootstrap {
  private readonly control_plane_dependencies: ControlPlaneDependencies;
  private readonly run_dependencies: RunDependencies;

  constructor(database: Database) {
    this.control_plane_dependencies = new ControlPlaneDependencies(database);
    this.run_dependencies = new RunDependencies(database, this.control_plane_dependencies);
  }

  async createCoordinator(mappings: TenantMapping[], shutdown_signal: AbortSignal): Promise<Coordinator> {
    const task_gateways = new Map<string, TaskGateway>();
    for (const mapping of mappings) {
      shutdown_signal.throwIfAborted();
      task_gateways.set(mapping.tenant_id, await this.createVerifiedGateway(mapping, shutdown_signal));
    }
    return new Coordinator(
      this.run_dependencies.run_dispatch_service,
      task_gateways,
      this.control_plane_dependencies.tenant_service,
    );
  }

  private async createVerifiedGateway(mapping: TenantMapping, shutdown_signal: AbortSignal): Promise<TaskGateway> {
    const tenant = await this.control_plane_dependencies.tenant_service.findActiveTenant(mapping.tenant_id);
    if (tenant?.kind !== 'customer') {
      throw new Error('Coordinator tenant mapping is unavailable');
    }

    const client = ElCapitanClient.create(mapping.credentials);
    await AgentRunTaskDefinition.verifyMapping(client.task_definitions, mapping, shutdown_signal);
    return new ElCapitanDispatch(
      client.tasks,
      mapping.definition_version_id,
      mapping.session_definition?.definition_version_id,
      client.suspensions,
    );
  }
}
