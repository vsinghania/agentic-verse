import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import type { ModelProvider } from '@openai/agents';

import { ControlPlaneDependencies } from '../../src/bootstrap/control_plane_dependencies.js';
import { RunDependencies } from '../../src/bootstrap/run_dependencies.js';
import { WorkerBootstrap } from '../../src/bootstrap/worker_bootstrap.js';
import type { ElCapitanMapping } from '../../src/el_capitan/el_capitan.types.js';
import type { ElCapitanMappingLookup } from '../../src/el_capitan/el_capitan_mapping_lookup_interface.js';
import { Config } from '../../src/platform/config/config.js';
import type { Database } from '../../src/platform/database/database.js';
import type { DispatchReservation } from '../../src/run/run.types.js';
import { RunDeliveryRejected } from '../../src/run/run_execution_error.js';
import { RunExecutor } from '../../src/run/run_executor.js';
import { OpenAiRuntime } from '../../src/runtime/adapters/openai_runtime.js';
import { RuntimeRegistry } from '../../src/runtime/runtime_registry.js';
import type { CleanupScope } from './cleanup.js';
import type { EngineApi } from './engine_api.js';
import { createMappingService } from './mappings.js';

const POLL_MS = 50;
const BATCH_SIZE = 20;
const EXECUTION_TIMEOUT_MS = 20_000;

/**
 * Stands in for the coordinator, the El Capitan engine and the worker in one process. Admission, dispatch, execution
 * and reconciliation are the real services. Only the task transport and the model provider are replaced.
 */
export class LocalRunWorker {
  private readonly run_dependencies: RunDependencies;
  private readonly run_executor: RunExecutor;
  private readonly mappings: ElCapitanMappingLookup;
  private readonly shutdown_controller = new AbortController();
  private readonly worker_id = randomUUID();

  private constructor(
    database: Database,
    env: NodeJS.ProcessEnv,
    private readonly engine: EngineApi,
    model_provider: ModelProvider,
  ) {
    this.run_dependencies = new RunDependencies(database, new ControlPlaneDependencies(database));
    this.mappings = createMappingService(database, env);
    const tools = new WorkerBootstrap(database, Config.parse(env)).createToolProvider();
    const adapter = new OpenAiRuntime(model_provider, tools);
    this.run_executor = new RunExecutor(
      this.run_dependencies.run_attempt_service,
      new RuntimeRegistry([{ kind: 'openai_agents', adapter }]),
    );
  }

  static start(
    context: CleanupScope,
    database: Database,
    env: NodeJS.ProcessEnv,
    engine: EngineApi,
    model_provider: ModelProvider,
  ): void {
    const worker = new LocalRunWorker(database, env, engine, model_provider);
    const finished = worker.work();
    // The cleanup below reports a failure. Until then it must not end the process as an unhandled rejection.
    finished.catch(() => undefined);
    context.after(async () => {
      worker.shutdown_controller.abort();
      await finished;
    });
  }

  private async work(): Promise<void> {
    const shutdown_signal = this.shutdown_controller.signal;
    while (!shutdown_signal.aborted) {
      for (const { enabled, mapping } of await this.mappings.loadMappings()) {
        if (enabled && mapping && this.isAcceptedByEngine(mapping)) {
          await this.drainTenant(mapping.tenant_id);
        }
      }
      await delay(POLL_MS, undefined, { signal: shutdown_signal }).catch(() => undefined);
    }
  }

  // A mapping must have both current credentials to receive work. A successful run after rotation checks both.
  private isAcceptedByEngine(mapping: ElCapitanMapping): boolean {
    const key = mapping.credentials.api_key;
    return this.engine.tenants.get(key)?.id === mapping.el_capitan_tenant_id &&
      this.engine.brokerUrls.get(key) === mapping.broker_url;
  }

  private async drainTenant(tenant_id: string): Promise<void> {
    const dispatch = this.run_dependencies.run_dispatch_service;
    await dispatch.admitApiBatch(tenant_id, undefined, BATCH_SIZE);
    let reservation = await dispatch.reserve(tenant_id);
    while (reservation) {
      if (await dispatch.prepare(reservation)) {
        await dispatch.finish(reservation, { kind: 'accepted', task_id: reservation.run_id });
        const succeeded = await this.executeTask(reservation);
        await this.reportTerminalStatus(reservation, succeeded);
      }
      reservation = await dispatch.reserve(tenant_id);
    }
  }

  /** Retries like the engine: a new attempt with a higher fence, until one succeeds, is final or none is left. */
  private async executeTask({ tenant_id, run_id, policy }: DispatchReservation): Promise<boolean> {
    for (let attempt = 1; attempt <= policy.max_attempts; attempt++) {
      const identity = {
        el_capitan_task_id: run_id,
        el_capitan_attempt_id: randomUUID(),
        fencing_token: BigInt(attempt),
        worker_id: this.worker_id,
      };
      const execution_signal = AbortSignal.timeout(EXECUTION_TIMEOUT_MS);
      try {
        await this.run_executor.executeRun({ tenant_id, kind: 'customer' }, run_id, 'api', identity, execution_signal);
        return true;
      } catch (error) {
        if (error instanceof RunDeliveryRejected) {
          return false;
        }
      }
    }
    return false;
  }

  private async reportTerminalStatus({ tenant_id, run_id }: DispatchReservation, succeeded: boolean): Promise<void> {
    const dispatch = this.run_dependencies.run_dispatch_service;
    const bound_runs = await dispatch.scanBoundRuns([tenant_id], undefined, BATCH_SIZE);
    const bound_run = bound_runs.find((run) => run.id === run_id);
    if (bound_run) {
      await dispatch.reconcile(bound_run, succeeded ? 'succeeded' : 'failed');
    }
  }
}
