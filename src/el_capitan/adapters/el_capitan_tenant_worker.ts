import { ElCapitanWorker } from 'el-capitan-sdk';
import type { ElCapitanClient, TaskHandler, WorkerLogger } from 'el-capitan-sdk';

import { Id } from '../../lib/id.js';
import { logger } from '../../platform/logging/logger.js';
import type { RunExecutorInterface } from '../../run/run_executor_interface.js';
import type { ExternalRunAdmission } from '../../run/run_service_interface.js';
import type { WorkerRunner } from '../../worker/worker_runner_interface.js';
import type { ElCapitanMapping, EngineAccess } from '../el_capitan.types.js';
import type { ElCapitanMappingLookup } from '../el_capitan_mapping_lookup_interface.js';
import { MappingSubscriptions } from '../mapping_subscriptions.js';
import { AgentRunTaskDefinition } from './agent_run_task_definition.js';
import { AgentRunTaskHandler } from './agent_run_task_handler.js';
import { ElCapitanClientFactory } from './el_capitan_client_factory.js';
import { ElCapitanMappingVerifier } from './el_capitan_mapping_verifier.js';

// The longest drain the SDK accepts. An attempt that outlasts it is aborted and retried by the engine.
const RETIREMENT_DRAIN_MS = 300_000;

/**
 * Runs one SDK worker for one mapping revision. The SDK reconnects its broker subscriptions. Every other recovery
 * needs a new instance with its own worker identity, which the supervisor schedules.
 */
export class ElCapitanTenantWorker implements WorkerRunner {
  private readonly retirement = new AbortController();
  private readonly drain_limit = new AbortController();

  constructor(
    private readonly mapping: ElCapitanMapping,
    private readonly engine_access: EngineAccess,
    private readonly mapping_lookup: ElCapitanMappingLookup,
    private readonly external_run_admission: ExternalRunAdmission,
    private readonly run_executor: RunExecutorInterface,
    private readonly shutdown_drain_ms: number,
  ) {}

  async run(shutdown_signal: AbortSignal, retirement_signal: AbortSignal): Promise<void> {
    // Each of these only stops intake. Assigned work keeps its own SDK signal until its drain limit.
    const intake_signal = AbortSignal.any([shutdown_signal, retirement_signal, this.retirement.signal]);
    let drain_timer: NodeJS.Timeout | undefined;
    const limitDrain = () => {
      drain_timer = setTimeout(() => this.drain_limit.abort(), this.shutdown_drain_ms);
    };
    shutdown_signal.addEventListener('abort', limitDrain, { once: true });
    try {
      const client = ElCapitanClientFactory.create(this.engine_access);
      await AgentRunTaskDefinition.verifyMapping(client.task_definitions, this.mapping, intake_signal);
      intake_signal.throwIfAborted();
      await this.createWorker(client).run(intake_signal);
    } catch (error) {
      // The SDK worker returns normally when intake stops. Only cancelled verification throws, with the signal's reason.
      if (intake_signal.aborted && error === intake_signal.reason) {
        return;
      }
      throw ElCapitanMappingVerifier.translateError(error);
    } finally {
      shutdown_signal.removeEventListener('abort', limitDrain);
      clearTimeout(drain_timer);
    }
  }

  private createWorker(client: ElCapitanClient): ElCapitanWorker {
    const worker_id = `av-${Id.generate()}`;
    return ElCapitanWorker.create({
      ...this.engine_access,
      broker_url: this.mapping.broker_url,
      worker_id,
      concurrency_per_subscription: this.mapping.concurrency_per_subscription,
      shutdown_drain_ms: RETIREMENT_DRAIN_MS,
      handlers: this.createHandlers(client, worker_id),
      logger: this.createSdkLogger(),
    });
  }

  private createHandlers(client: ElCapitanClient, worker_id: string): TaskHandler[] {
    return MappingSubscriptions.list(this.mapping).map((subscription) => new AgentRunTaskHandler(
      this.mapping,
      subscription,
      worker_id,
      this.mapping_lookup,
      client.tasks,
      this.external_run_admission,
      this.run_executor,
      this.drain_limit.signal,
      () => this.retirement.abort(),
    ));
  }

  // Warnings keep only safe identifiers. The SDK also reports free-form error and correlation fields.
  private createSdkLogger(): WorkerLogger {
    return {
      info: (fields, event) => logger.info(fields, event),
      warn: (fields, event) => logger.warn({
        worker_id: fields.worker_id,
        task_id: fields.task_id,
        attempt_id: fields.attempt_id,
        status: fields.status,
      }, event),
    };
  }
}
