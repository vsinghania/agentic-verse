import { Coordinator } from '../coordinator/coordinator.js';
import type { TaskGateway } from '../coordinator/task_gateway_interface.js';
import { ElCapitanClient } from '../el_capitan/adapters/el_capitan_client.js';
import { ElCapitanDispatch } from '../el_capitan/adapters/el_capitan_dispatch.js';
import { ExecuteDefinition } from '../el_capitan/adapters/execute_definition.js';
import { TenantWorker } from '../el_capitan/adapters/tenant_worker.js';
import type { TenantMapping } from '../el_capitan/el_capitan.types.js';
import type { Database } from '../platform/database/database.js';
import { RunAttemptService } from '../run/run_attempt_service.js';
import { RunDispatchService } from '../run/run_dispatch_service.js';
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
      gateways.set(mapping.tenant_id, new ElCapitanDispatch(client.tasks, mapping.definition_version_id));
    }
    return new Coordinator(
      new RunDispatchService(this.database.transactions, this.runs.runs, this.runs.attempts, this.runs.outbox),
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
    const execution = new RunExecution(
      new RunAttemptService(this.database.transactions, this.runs.runs, this.runs.attempts), runtime,
    );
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
