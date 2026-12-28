import { WorkflowWorker } from 'el-capitan-sdk';
import type { WorkerHandlerRegistration, WorkerLogger, WorkerTask, WorkflowClient } from 'el-capitan-sdk';

import { Id } from '../../lib/id.js';
import { logger } from '../../platform/logging/logger.js';
import type { RunExecutorInterface } from '../../run/run_executor_interface.js';
import type { ExternalRunAdmission } from '../../run/run_service_interface.js';
import type { WorkerRunner } from '../../worker/worker_runner_interface.js';
import type { ElCapitanMapping } from '../el_capitan.types.js';
import type { ElCapitanMappingLookup } from '../el_capitan_mapping_lookup_interface.js';
import { AgentRunTaskDefinition } from './agent_run_task_definition.js';
import { AgentRunTaskHandler } from './agent_run_task_handler.js';
import { ElCapitanClient } from './el_capitan_client.js';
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
      const client = ElCapitanClient.create(this.mapping.credentials);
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

  private createWorker(client: WorkflowClient): WorkflowWorker {
    const worker_id = `av-${Id.generate()}`;
    return WorkflowWorker.create({
      ...this.mapping.credentials,
      broker_url: this.mapping.broker_url,
      worker_id,
      concurrency: this.mapping.concurrency,
      shutdown_drain_ms: RETIREMENT_DRAIN_MS,
      handlers: this.createHandlers(client, worker_id),
      logger: this.createSdkLogger(),
    });
  }

  private createHandlers(client: WorkflowClient, worker_id: string): WorkerHandlerRegistration[] {
    const session = this.mapping.session_definition;
    const execute_handler = new AgentRunTaskHandler(
      this.mapping,
      worker_id,
      this.mapping_lookup,
      client.tasks,
      this.external_run_admission,
      this.run_executor,
      () => this.retirement.abort(),
    );
    // The SDK has one fixed drain limit. Process shutdown needs a shorter one, so it aborts assigned work here.
    const handler = (task: WorkerTask, execution_signal: AbortSignal) =>
      execute_handler.handle(task, AbortSignal.any([execution_signal, this.drain_limit.signal]));

    const handlers: WorkerHandlerRegistration[] = [{
      definition: AgentRunTaskDefinition.reference,
      expected_content_hash: this.mapping.content_hash,
      handler,
    }];
    if (session) {
      handlers.push({
        definition: AgentRunTaskDefinition.session_reference,
        expected_content_hash: session.content_hash,
        handler,
      });
    }
    return handlers;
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
