import { CredentialCipher } from '../credential/credential_cipher.js';
import { CredentialService } from '../credential/credential_service.js';
import { CredentialRepository } from '../credential/repositories/credential_repository.js';
import { ManagedMcp } from '../mcp_server/adapters/managed_mcp.js';
import { McpEgressPolicy } from '../mcp_server/adapters/mcp_egress_policy.js';
import { McpServerRepository } from '../mcp_server/repositories/mcp_server_repository.js';
import type { ApiConfig } from '../platform/config/config.js';
import { OpenAiRuntime } from '../runtime/adapters/openai_runtime.js';
import { UnavailableRuntime } from '../runtime/adapters/unavailable_runtime.js';
import { Coordinator } from '../coordinator/coordinator.js';
import type { TaskGateway } from '../coordinator/task_gateway_interface.js';
import { ElCapitanClient } from '../el_capitan/adapters/el_capitan_client.js';
import { ElCapitanDispatch } from '../el_capitan/adapters/el_capitan_dispatch.js';
import { ExecuteDefinition } from '../el_capitan/adapters/execute_definition.js';
import { TenantWorker } from '../el_capitan/adapters/tenant_worker.js';
import type { TenantMapping } from '../el_capitan/el_capitan.types.js';
import type { Database } from '../platform/database/database.js';
import { RunExecution } from '../run/run_execution.js';
import type { RuntimeAdapter } from '../runtime/runtime_interface.js';
import { RegistryDependencies } from './registry_dependencies.js';
import { RunDependencies } from './run_dependencies.js';

export class ExecutionRoles {
  private readonly registry: RegistryDependencies;
  private readonly runs: RunDependencies;

  constructor(private readonly database: Database) {
    this.registry = new RegistryDependencies(database);
    this.runs = new RunDependencies(database, this.registry);
  }

  createRuntime(config: ApiConfig): RuntimeAdapter {
    if (!config.openai_api_key) {
      return new UnavailableRuntime();
    }
    return OpenAiRuntime.create(config.openai_api_key, this.createManagedTools(config));
  }

  createManagedTools(config: ApiConfig) {
    const transactions = this.database.transactions;
    const encryption = config.credential_encryption;
    const credentials = new CredentialService(
      new CredentialRepository(transactions),
      this.registry.subjects,
      encryption && new CredentialCipher(encryption.key, encryption.key_id),
    );
    return new ManagedMcp(
      this.registry.tools,
      new McpServerRepository(transactions, transactions, this.registry.tools),
      credentials,
      new McpEgressPolicy(config.mcp.allowed_origins, config.mcp.allow_loopback),
      config.tool_timeout_ms,
      config.idempotent_tool_ids,
    );
  }

  async createCoordinator(mappings: TenantMapping[], signal: AbortSignal) {
    const gateways = new Map<string, TaskGateway>();
    for (const mapping of mappings) {
      signal.throwIfAborted();
      if ((await this.registry.tenants.findActiveTenant(mapping.tenant_id))?.kind !== 'customer') {
        throw new Error('Coordinator tenant mapping is unavailable');
      }
      const client = ElCapitanClient.create(mapping.credentials);
      await ExecuteDefinition.verify(
        client.task_definitions, mapping.definition_version_id, mapping.content_hash, signal,
      );
      const session = mapping.session_definition;
      if (session) {
        await ExecuteDefinition.verify(client.task_definitions, session.definition_version_id, session.content_hash, signal, 2n);
      }
      gateways.set(mapping.tenant_id, new ElCapitanDispatch(
        client.tasks,
        mapping.definition_version_id,
        session?.definition_version_id,
        client.suspensions,
      ));
    }
    return new Coordinator(
      this.runs.dispatch,
      gateways,
      this.registry.tenants,
    );
  }

  async runWorkers(
    mappings: TenantMapping[],
    runtime: RuntimeAdapter,
    drain_ms: number,
    shutdown_signal: AbortSignal,
  ): Promise<void> {
    const execution = new RunExecution(this.runs.attempt_service, runtime);
    const failed = new AbortController();
    const signal = AbortSignal.any([failed.signal, shutdown_signal]);
    const tasks = mappings.map((mapping) => this.runWorker(mapping, execution, drain_ms, signal, failed));
    const outcomes = await Promise.allSettled(tasks);
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        throw outcome.reason;
      }
    }
  }

  private async runWorker(
    mapping: TenantMapping,
    execution: RunExecution,
    drain_ms: number,
    signal: AbortSignal,
    failed: AbortController,
  ): Promise<void> {
    try {
      await new TenantWorker(mapping, this.registry.tenants, this.runs.admission, execution, drain_ms).run(signal);
    } catch (error) {
      failed.abort();
      throw error;
    }
  }
}
