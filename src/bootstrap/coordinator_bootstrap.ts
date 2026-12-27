import { Coordinator } from '../coordinator/coordinator.js';
import type { TaskGateway } from '../coordinator/task_gateway_interface.js';
import { ElCapitanClient } from '../el_capitan/adapters/el_capitan_client.js';
import { ElCapitanDispatch } from '../el_capitan/adapters/el_capitan_dispatch.js';
import { ExecuteDefinition } from '../el_capitan/adapters/execute_definition.js';
import type { TenantMapping } from '../el_capitan/el_capitan.types.js';
import type { Database } from '../platform/database/database.js';
import { RegistryDependencies } from './registry_dependencies.js';
import { RunDependencies } from './run_dependencies.js';

export class CoordinatorBootstrap {
  private readonly registry: RegistryDependencies;
  private readonly runs: RunDependencies;

  constructor(database: Database) {
    this.registry = new RegistryDependencies(database);
    this.runs = new RunDependencies(database, this.registry);
  }

  async createCoordinator(mappings: TenantMapping[], shutdown_signal: AbortSignal): Promise<Coordinator> {
    const gateways = new Map<string, TaskGateway>();
    for (const mapping of mappings) {
      shutdown_signal.throwIfAborted();
      gateways.set(mapping.tenant_id, await this.createVerifiedGateway(mapping, shutdown_signal));
    }
    return new Coordinator(this.runs.dispatch, gateways, this.registry.tenants);
  }

  private async createVerifiedGateway(mapping: TenantMapping, shutdown_signal: AbortSignal): Promise<TaskGateway> {
    const tenant = await this.registry.tenants.findActiveTenant(mapping.tenant_id);
    if (tenant?.kind !== 'customer') {
      throw new Error('Coordinator tenant mapping is unavailable');
    }

    const client = ElCapitanClient.create(mapping.credentials);
    await ExecuteDefinition.verifyMapping(client.task_definitions, mapping, shutdown_signal);
    return new ElCapitanDispatch(
      client.tasks,
      mapping.definition_version_id,
      mapping.session_definition?.definition_version_id,
      client.suspensions,
    );
  }
}
