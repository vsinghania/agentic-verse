import { CredentialCipher } from '../credential/credential_cipher.js';
import { CredentialService } from '../credential/credential_service.js';
import { CredentialRepository } from '../credential/repositories/credential_repository.js';
import { ElCapitanWorkerFactory } from '../el_capitan/adapters/el_capitan_worker_factory.js';
import { McpToolProvider } from '../mcp_server/adapters/mcp_tool_provider.js';
import { McpEgressPolicy } from '../mcp_server/adapters/mcp_egress_policy.js';
import type { AppConfig } from '../platform/config/config.js';
import type { Database } from '../platform/database/database.js';
import { RunExecutor } from '../run/run_executor.js';
import { OpenAiRuntime } from '../runtime/adapters/openai_runtime.js';
import { RuntimeRegistry } from '../runtime/runtime_registry.js';
import type { RuntimeRegistration } from '../runtime/runtime_registry.js';
import type { RuntimeRegistryInterface } from '../runtime/runtime_registry_interface.js';
import type { ManagedToolInterface } from '../tool/managed_tool_interface.js';
import { WorkerSupervisor } from '../worker/worker_supervisor.js';
import { ControlPlaneDependencies } from './control_plane_dependencies.js';
import { MappingDependencies } from './mapping_dependencies.js';
import { RunDependencies } from './run_dependencies.js';

// Leaves time to close the database and flush traces after the SDK drains assigned work.
const CLEANUP_ALLOWANCE_MS = 1000;

export class WorkerBootstrap {
  private readonly control_plane_dependencies: ControlPlaneDependencies;
  private readonly run_dependencies: RunDependencies;
  private readonly mapping_dependencies: MappingDependencies;

  constructor(private readonly database: Database, private readonly app_config: AppConfig) {
    this.control_plane_dependencies = new ControlPlaneDependencies(database);
    const { tenant_service } = this.control_plane_dependencies;
    this.run_dependencies = new RunDependencies(database, this.control_plane_dependencies);
    this.mapping_dependencies = new MappingDependencies(database, app_config, tenant_service);
  }

  createSupervisor(runtime_registry: RuntimeRegistryInterface = this.createRuntimeRegistry()): WorkerSupervisor {
    const { mapping_service, mapping_transport } = this.mapping_dependencies;
    const { run_service, run_attempt_service } = this.run_dependencies;
    const run_executor = new RunExecutor(run_attempt_service, runtime_registry);
    const drain_ms = Math.max(1, this.app_config.process.shutdown_timeout_ms - CLEANUP_ALLOWANCE_MS);
    const { refresh_ms } = this.app_config.tenant_mappings;
    const worker_factory = new ElCapitanWorkerFactory(
      mapping_service,
      mapping_transport,
      run_service,
      run_executor,
      drain_ms,
    );
    return new WorkerSupervisor(mapping_service, worker_factory, refresh_ms);
  }

  /** Registers a runtime only when its provider is configured. A worker without any still starts and rejects those runs. */
  createRuntimeRegistry(): RuntimeRegistry {
    const registrations: RuntimeRegistration[] = [];
    const { openai_api_key } = this.app_config;
    if (openai_api_key) {
      registrations.push({
        kind: 'openai_agents',
        adapter: OpenAiRuntime.create(openai_api_key, this.createToolProvider()),
      });
    }
    return new RuntimeRegistry(registrations);
  }

  createToolProvider(): ManagedToolInterface {
    const { tool_service, subject_service, tenant_lock, mcp_server_repository, mcp_egress_origin_repository } =
      this.control_plane_dependencies;
    const { credential_encryption: encryption, mcp } = this.app_config;
    const credential_service = new CredentialService(
      new CredentialRepository(this.database.transactions),
      subject_service,
      encryption && new CredentialCipher(encryption.key, encryption.key_id),
      tenant_lock,
      this.database.transactions,
    );
    return new McpToolProvider(
      tool_service,
      mcp_server_repository,
      credential_service,
      new McpEgressPolicy(mcp_egress_origin_repository, mcp.allow_loopback),
      mcp.tool_timeout_ms,
    );
  }
}
