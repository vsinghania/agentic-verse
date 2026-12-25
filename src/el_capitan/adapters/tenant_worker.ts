import { setTimeout as delay } from 'node:timers/promises';

import { APIError, WorkerAuthenticationError, WorkflowWorker } from 'el-capitan-sdk';

import { Id } from '../../lib/id.js';
import { logger } from '../../platform/logging/logger.js';
import type { RunExecutionInterface } from '../../run/run_execution_interface.js';
import type { ExternalRunAdmission } from '../../run/run_service_interface.js';
import type { TenantIdentityLookup } from '../../tenant/tenant_identity_interface.js';
import type { TenantMapping } from '../el_capitan.types.js';
import { ElCapitanClient } from './el_capitan_client.js';
import { ExecuteDefinition } from './execute_definition.js';
import { ExecuteHandler } from './execute_handler.js';

export class TenantWorker {
  constructor(
    private readonly mapping: TenantMapping,
    private readonly tenants: TenantIdentityLookup,
    private readonly admission: ExternalRunAdmission,
    private readonly execution: RunExecutionInterface,
    private readonly drain_ms: number,
  ) {}

  async run(shutdown_signal: AbortSignal): Promise<void> {
    const mapping = this.mapping;
    const client = ElCapitanClient.create(mapping.credentials);
    const broker_url = mapping.broker_url;
    if (!broker_url || (await this.tenants.findActiveTenant(mapping.tenant_id))?.kind !== 'customer') {
      throw new Error('Worker tenant mapping is unavailable');
    }

    while (!shutdown_signal.aborted) {
      try {
        await ExecuteDefinition.verify(client.task_definitions, mapping.definition_version_id, mapping.content_hash, shutdown_signal);
        const session = mapping.session_definition;
        if (session) {
          await ExecuteDefinition.verify(
            client.task_definitions,
            session.definition_version_id,
            session.content_hash,
            shutdown_signal,
            2n,
          );
        }
        if (shutdown_signal.aborted) {
          return;
        }
        const worker_id = `av-${Id.generate()}`;
        const handler = new ExecuteHandler(
          mapping.tenant_id, worker_id, mapping.definition_version_id, this.tenants,
          client.tasks, this.admission, this.execution, session,
        );
        const worker = WorkflowWorker.create({
          ...mapping.credentials,
          broker_url,
          worker_id,
          concurrency: mapping.concurrency,
          shutdown_drain_ms: this.drain_ms,
          handlers: [{
            definition: ExecuteDefinition.reference,
            expected_content_hash: mapping.content_hash,
            handler: handler.handle.bind(handler),
          }, ...(session ? [{
            definition: ExecuteDefinition.session_reference,
            expected_content_hash: session.content_hash,
            handler: handler.handle.bind(handler),
          }] : [])],
          logger: {
            info: (fields, event) => logger.info(fields, event),
            warn: (fields, event) => logger.warn({
              worker_id: fields.worker_id,
              task_id: fields.task_id,
              attempt_id: fields.attempt_id,
              status: fields.status,
            }, event),
          },
        });
        await worker.run(shutdown_signal);
        return;
      } catch (error) {
        if (shutdown_signal.aborted) {
          return;
        }
        if (!(error instanceof WorkerAuthenticationError || error instanceof APIError && error.status === 401)) {
          throw error;
        }
        logger.warn({ tenant_id: mapping.tenant_id, err: error }, 'Worker authentication was rejected');
        await this.waitToReconnect(shutdown_signal);
      }
    }
  }

  private async waitToReconnect(signal: AbortSignal): Promise<void> {
    try {
      await delay(1000, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) {
        throw error;
      }
    }
  }
}
