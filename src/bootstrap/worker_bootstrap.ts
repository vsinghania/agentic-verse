import { CredentialCipher } from '../credential/credential_cipher.js';
import { CredentialService } from '../credential/credential_service.js';
import { CredentialRepository } from '../credential/repositories/credential_repository.js';
import { TenantWorker } from '../el_capitan/adapters/tenant_worker.js';
import type { TenantMapping } from '../el_capitan/el_capitan.types.js';
import { ManagedMcp } from '../mcp_server/adapters/managed_mcp.js';
import { McpEgressPolicy } from '../mcp_server/adapters/mcp_egress_policy.js';
import { McpServerRepository } from '../mcp_server/repositories/mcp_server_repository.js';
import type { AppConfig } from '../platform/config/config.js';
import type { Database } from '../platform/database/database.js';
import { RunExecution } from '../run/run_execution.js';
import { OpenAiRuntime } from '../runtime/adapters/openai_runtime.js';
import { UnavailableRuntime } from '../runtime/adapters/unavailable_runtime.js';
import type { RuntimeAdapter } from '../runtime/runtime_interface.js';
import type { ManagedToolInterface } from '../tool/managed_tool_interface.js';
import { WorkerSupervisor } from '../worker/worker_supervisor.js';
import { RegistryDependencies } from './registry_dependencies.js';
import { RunDependencies } from './run_dependencies.js';

// Leaves time to close the database and flush traces after the SDK drains assigned work.
const CLEANUP_ALLOWANCE_MS = 1000;

export class WorkerBootstrap {
  private readonly registry: RegistryDependencies;
  private readonly runs: RunDependencies;

  constructor(private readonly database: Database, private readonly config: AppConfig) {
    this.registry = new RegistryDependencies(database);
    this.runs = new RunDependencies(database, this.registry);
  }

  createSupervisor(mappings: TenantMapping[], runtime = this.createRuntime()): WorkerSupervisor {
    const execution = new RunExecution(this.runs.attempt_service, runtime);
    const drain_ms = Math.max(1, this.config.process.shutdown_timeout_ms - CLEANUP_ALLOWANCE_MS);
    const workers = mappings.map((mapping) =>
      new TenantWorker(mapping, this.registry.tenants, this.runs.admission, execution, drain_ms)
    );
    return new WorkerSupervisor(workers);
  }

  createRuntime(): RuntimeAdapter {
    if (!this.config.openai_api_key) {
      return new UnavailableRuntime();
    }
    return OpenAiRuntime.create(this.config.openai_api_key, this.createManagedTools());
  }

  createManagedTools(): ManagedToolInterface {
    const transactions = this.database.transactions;
    const { credential_encryption: encryption, mcp } = this.config;
    const credentials = new CredentialService(
      new CredentialRepository(transactions),
      this.registry.subjects,
      encryption && new CredentialCipher(encryption.key, encryption.key_id),
    );
    return new ManagedMcp(
      this.registry.tools,
      new McpServerRepository(transactions, transactions, this.registry.tools),
      credentials,
      new McpEgressPolicy(this.registry.mcp_origins, mcp.allow_loopback),
      mcp.tool_timeout_ms,
    );
  }
}
