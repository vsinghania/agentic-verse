import { Coordinator } from '../coordinator/coordinator.js';
import { TaskGatewayDirectory } from '../coordinator/task_gateway_directory.js';
import { ElCapitanGatewayFactory } from '../el_capitan/adapters/el_capitan_gateway_factory.js';
import type { AppConfig } from '../platform/config/config.js';
import type { Database } from '../platform/database/database.js';
import { ControlPlaneDependencies } from './control_plane_dependencies.js';
import { MappingDependencies } from './mapping_dependencies.js';
import { RunDependencies } from './run_dependencies.js';

export class CoordinatorBootstrap {
  private readonly run_dependencies: RunDependencies;
  private readonly mapping_dependencies: MappingDependencies;

  constructor(database: Database, private readonly app_config: AppConfig) {
    const control_plane_dependencies = new ControlPlaneDependencies(database);
    this.run_dependencies = new RunDependencies(database, control_plane_dependencies);
    this.mapping_dependencies = new MappingDependencies(database, app_config, control_plane_dependencies.tenant_service);
  }

  createCoordinator(): Coordinator {
    const { mapping_service, mapping_transport, mapping_verifier } = this.mapping_dependencies;
    return new Coordinator(
      this.run_dependencies.run_dispatch_service,
      new TaskGatewayDirectory(
        mapping_service,
        new ElCapitanGatewayFactory(mapping_verifier, mapping_transport),
        this.app_config.tenant_mappings.refresh_ms,
      ),
    );
  }
}
