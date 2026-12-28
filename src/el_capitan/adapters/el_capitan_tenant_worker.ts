import { WorkflowWorker } from 'el-capitan-sdk';
import type { WorkerHandlerRegistration, WorkerLogger, WorkflowClient } from 'el-capitan-sdk';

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

/**
 * Runs one SDK worker for one mapping revision. The SDK reconnects its broker subscriptions. Every other recovery
 * needs a new instance with its own worker identity, which the supervisor schedules.
 */
export class ElCapitanTenantWorker implements WorkerRunner {
  private readonly retirement = new AbortController();

  constructor(
    private readonly mapping: ElCapitanMapping,
    private readonly mapping_lookup: ElCapitanMappingLookup,
    private readonly external_run_admission: ExternalRunAdmission,
    private readonly run_executor: RunExecutorInterface,
    private readonly timing: Readonly<{ drain_ms: number; refresh_ms: number }>,
  ) {}

  async run(shutdown_signal: AbortSignal): Promise<void> {
    try {
      const client = ElCapitanClient.create(this.mapping.credentials);
      await AgentRunTaskDefinition.verifyMapping(client.task_definitions, this.mapping, shutdown_signal);
      shutdown_signal.throwIfAborted();
      // Both signals only stop intake. Assigned work keeps its own SDK signal until the drain deadline.
      await this.createWorker(client).run(AbortSignal.any([shutdown_signal, this.retirement.signal]));
    } catch (error) {
      // The SDK worker returns normally on shutdown. Only cancelled verification throws, with the signal's reason.
      if (shutdown_signal.aborted && error === shutdown_signal.reason) {
        return;
      }
      throw ElCapitanMappingVerifier.translateError(error);
    }
  }

  private createWorker(client: WorkflowClient): WorkflowWorker {
    const worker_id = `av-${Id.generate()}`;
    return WorkflowWorker.create({
      ...this.mapping.credentials,
      broker_url: this.mapping.broker_url,
      worker_id,
      concurrency: this.mapping.concurrency,
      shutdown_drain_ms: this.timing.drain_ms,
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
      { retire: () => this.retirement.abort(), refresh_ms: this.timing.refresh_ms },
    );
    const handler = execute_handler.handle.bind(execute_handler);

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
