import { setTimeout as delay } from 'node:timers/promises';

import { APIError, WorkerAuthenticationError, WorkflowWorker } from 'el-capitan-sdk';
import type { WorkerHandlerRegistration, WorkerLogger, WorkflowClient } from 'el-capitan-sdk';

import { Id } from '../../lib/id.js';
import { logger } from '../../platform/logging/logger.js';
import type { RunExecutorInterface } from '../../run/run_executor_interface.js';
import type { ExternalRunAdmission } from '../../run/run_service_interface.js';
import type { TenantIdentityLookup } from '../../tenant/tenant_identity_interface.js';
import type { WorkerRunner } from '../../worker/worker_runner_interface.js';
import type { TenantMapping } from '../el_capitan.types.js';
import { ElCapitanClient } from './el_capitan_client.js';
import { AgentRunTaskDefinition } from './agent_run_task_definition.js';
import { AgentRunTaskHandler } from './agent_run_task_handler.js';

const RECONNECT_DELAY_MS = 1000;

export class ElCapitanTenantWorker implements WorkerRunner {
  constructor(
    private readonly mapping: TenantMapping,
    private readonly tenant_identity_lookup: TenantIdentityLookup,
    private readonly external_run_admission: ExternalRunAdmission,
    private readonly run_executor: RunExecutorInterface,
    private readonly drain_ms: number,
  ) {}

  /** The SDK reconnects its broker subscriptions. This loop only recovers from rejected credentials. */
  async run(shutdown_signal: AbortSignal): Promise<void> {
    const broker_url = await this.requireActiveTenantBrokerUrl();
    const client = ElCapitanClient.create(this.mapping.credentials);

    while (!shutdown_signal.aborted) {
      try {
        await AgentRunTaskDefinition.verifyMapping(client.task_definitions, this.mapping, shutdown_signal);
        shutdown_signal.throwIfAborted();
        const worker = this.createWorker(client, broker_url);
        await worker.run(shutdown_signal);
        return;
      } catch (error) {
        // The SDK worker returns normally on shutdown. Only cancelled verification throws, with the signal's reason.
        if (shutdown_signal.aborted && error === shutdown_signal.reason) {
          return;
        }
        if (shutdown_signal.aborted || !this.isAuthenticationFailure(error)) {
          throw error;
        }
        logger.warn({ tenant_id: this.mapping.tenant_id, err: error }, 'Worker authentication was rejected');
        await this.waitToReconnect(shutdown_signal);
      }
    }
  }

  private async requireActiveTenantBrokerUrl(): Promise<string> {
    const { broker_url, tenant_id } = this.mapping;
    const tenant = broker_url ? await this.tenant_identity_lookup.findActiveTenant(tenant_id) : undefined;
    if (!broker_url || tenant?.kind !== 'customer') {
      throw new Error('Worker tenant mapping is unavailable');
    }
    return broker_url;
  }

  // An SDK worker runs once, so every reconnection needs a new worker with its own identity.
  private createWorker(client: WorkflowClient, broker_url: string): WorkflowWorker {
    const worker_id = `av-${Id.generate()}`;
    return WorkflowWorker.create({
      ...this.mapping.credentials,
      broker_url,
      worker_id,
      concurrency: this.mapping.concurrency,
      shutdown_drain_ms: this.drain_ms,
      handlers: this.createHandlers(client, worker_id),
      logger: this.createSdkLogger(),
    });
  }

  private createHandlers(client: WorkflowClient, worker_id: string): WorkerHandlerRegistration[] {
    const session = this.mapping.session_definition;
    const execute_handler = new AgentRunTaskHandler(
      this.mapping.tenant_id,
      worker_id,
      this.mapping.definition_version_id,
      this.tenant_identity_lookup,
      client.tasks,
      this.external_run_admission,
      this.run_executor,
      session,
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

  private isAuthenticationFailure(error: unknown): boolean {
    return error instanceof WorkerAuthenticationError || error instanceof APIError && error.status === 401;
  }

  private async waitToReconnect(shutdown_signal: AbortSignal): Promise<void> {
    try {
      await delay(RECONNECT_DELAY_MS, undefined, { signal: shutdown_signal });
    } catch (error) {
      const is_cancelled = shutdown_signal.aborted && error instanceof Error && error.name === 'AbortError';
      if (!is_cancelled) {
        throw error;
      }
    }
  }
}
