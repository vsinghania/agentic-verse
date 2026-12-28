import { setTimeout as delay } from 'node:timers/promises';

import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';

import { logger } from '../platform/logging/logger.js';
import type { BoundRun, DispatchReservation } from '../run/run.types.js';
import type { RunDispatchInterface } from '../run/run_dispatch_interface.js';
import type { TaskGatewayDirectory } from './task_gateway_directory.js';
import type { AdmissionWait, TaskGateway } from './task_gateway_interface.js';

const RECONCILE_BATCH_SIZE = 8;

export class Coordinator {
  private readonly after_queued = new Map<string, string | undefined>();
  private after_run: string | undefined;
  private last_tenant_id: string | undefined;

  constructor(
    private readonly run_dispatch_service: RunDispatchInterface,
    private readonly task_gateway_directory: TaskGatewayDirectory,
    private readonly poll_ms = 500,
  ) {}

  async run(shutdown_signal: AbortSignal): Promise<void> {
    while (!shutdown_signal.aborted) {
      try {
        await this.poll(shutdown_signal);
      } catch (error) {
        if (!shutdown_signal.aborted) {
          logger.warn({ err: error }, 'Coordinator poll failed');
        }
      }
      await delay(this.poll_ms, undefined, { signal: shutdown_signal }).catch((error: unknown) => {
        if (!shutdown_signal.aborted) {
          throw error;
        }
      });
    }
  }

  async poll(signal: AbortSignal): Promise<void> {
    if (await this.task_gateway_directory.refreshWhenDue()) {
      await this.handleMappingRefresh();
    }
    if (signal.aborted) {
      return;
    }
    const tenant_id = this.selectNextTenant();
    if (tenant_id) {
      await this.dispatchNext(tenant_id, signal);
    }
    if (!signal.aborted) {
      await this.reconcileBatch(signal);
    }
  }

  private async handleMappingRefresh(): Promise<void> {
    const dispatchable = new Set(this.task_gateway_directory.dispatchable_tenant_ids);
    for (const tenant_id of this.after_queued.keys()) {
      if (!dispatchable.has(tenant_id)) {
        this.after_queued.delete(tenant_id);
      }
    }
    const tenant_id = await this.run_dispatch_service.findUnmappedPending(this.task_gateway_directory.mapped_tenant_ids);
    if (tenant_id) {
      logger.warn({ tenant_id }, 'Pending runs have no El Capitan tenant mapping');
    }
  }

  // The cursor is a tenant ID, not a position, so adding or removing mappings never skips the others.
  private selectNextTenant(): string | undefined {
    const tenant_ids = this.task_gateway_directory.dispatchable_tenant_ids;
    const last_tenant_id = this.last_tenant_id;
    const following = tenant_ids.find((tenant_id) => last_tenant_id === undefined || tenant_id > last_tenant_id);
    this.last_tenant_id = following ?? tenant_ids[0];
    return this.last_tenant_id;
  }

  private async dispatchNext(tenant_id: string, signal: AbortSignal): Promise<void> {
    const gateway = await this.task_gateway_directory.findGateway(tenant_id, signal);
    if (!gateway || signal.aborted || !await this.task_gateway_directory.confirmDispatch(tenant_id)) {
      return;
    }
    await this.admitQueuedSessionRuns(tenant_id);

    const reservation = await this.run_dispatch_service.reserve(tenant_id);
    if (!reservation || signal.aborted) {
      return;
    }
    // Preparation commits before the request, so a lost response is always replayed with the same content.
    const prepared = await this.run_dispatch_service.prepare(reservation);
    if (!prepared || signal.aborted) {
      return;
    }
    // Without authority, the prepared run stays pending and its reservation expires. A later replay uses the same key.
    if (!await this.task_gateway_directory.confirmDispatch(tenant_id)) {
      return;
    }

    const tracer = trace.getTracer('agenticverse.coordinator');
    await tracer.startActiveSpan('run.dispatch', (span) => this.submitPrepared(reservation, gateway, signal, span));
  }

  private async admitQueuedSessionRuns(tenant_id: string): Promise<void> {
    const after = this.after_queued.get(tenant_id);
    const cursor = await this.run_dispatch_service.admitApiBatch(tenant_id, after, RECONCILE_BATCH_SIZE);
    this.after_queued.set(tenant_id, cursor);
  }

  private async submitPrepared(
    reservation: DispatchReservation,
    gateway: TaskGateway,
    signal: AbortSignal,
    span: Span,
  ): Promise<void> {
    const fields = { tenant_id: reservation.tenant_id, run_id: reservation.run_id };
    try {
      const submission = await gateway.submitRun(reservation.run_id, signal, reservation.policy);
      const diagnostic = await this.run_dispatch_service.finish(reservation, submission.outcome);
      span.setAttribute('dispatch.outcome', submission.outcome.kind);
      if (!signal.aborted && (diagnostic || submission.outcome.kind !== 'accepted')) {
        span.setStatus({ code: SpanStatusCode.ERROR });
      }
      if (diagnostic && !signal.aborted) {
        logger.warn({ ...fields, diagnostic, err: submission.error }, 'El Capitan dispatch reported a diagnostic');
      }
    } catch (error) {
      if (!signal.aborted) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        logger.warn({ ...fields, err: error }, 'Run dispatch failed');
      }
    } finally {
      span.end();
    }
  }

  private async reconcileBatch(signal: AbortSignal): Promise<void> {
    const tenant_ids = this.task_gateway_directory.observable_tenant_ids;
    if (tenant_ids.length === 0) {
      return;
    }
    const rows = await this.run_dispatch_service.scanBoundRuns(tenant_ids, this.after_run, RECONCILE_BATCH_SIZE);
    const tracer = trace.getTracer('agenticverse.coordinator');
    for (const run of rows) {
      if (signal.aborted) {
        return;
      }
      await tracer.startActiveSpan('run.reconcile', (span) => this.reconcileRun(run, signal, span));
      this.after_run = run.id;
    }
    if (rows.length < RECONCILE_BATCH_SIZE) {
      this.after_run = undefined;
    }
  }

  private async reconcileRun(
    run: BoundRun,
    signal: AbortSignal,
    span: Span,
  ): Promise<void> {
    const fields = { run_id: run.id, tenant_id: run.tenant_id, task_id: run.el_capitan_task_id };
    try {
      const gateway = await this.task_gateway_directory.findGateway(run.tenant_id, signal);
      if (!gateway || signal.aborted) {
        return;
      }
      const observation = await gateway.observeTask(run.el_capitan_task_id, signal, run);
      const suspended = typeof observation === 'object';
      span.setAttribute('reconciliation.observed', suspended ? 'suspended' : observation);
      if (signal.aborted || observation === 'nonterminal') {
        return;
      }
      if (suspended) {
        await this.resumeSuspendedRun(run, observation, gateway, signal);
        return;
      }

      const discrepancy = await this.run_dispatch_service.reconcile(run, observation);
      if (discrepancy) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        logger.warn({ ...fields, state: observation, discrepancy }, 'Run and task states diverged');
      }
    } catch (error) {
      if (!signal.aborted) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        logger.warn({ ...fields, err: error }, 'El Capitan task reconciliation failed');
      }
    } finally {
      span.end();
    }
  }

  /**
   * A disabled mapping is still observed, but it never resumes work. The local slot is reserved first, and a lost
   * resume is repeated with the same key on a later poll.
   */
  private async resumeSuspendedRun(
    run: BoundRun,
    wait: AdmissionWait,
    gateway: TaskGateway,
    signal: AbortSignal,
  ): Promise<void> {
    if (!gateway.resumeAdmission || !await this.task_gateway_directory.confirmDispatch(run.tenant_id) ||
        !await this.run_dispatch_service.reserveWaitingRun(run)) {
      return;
    }
    signal.throwIfAborted();
    if (!await this.task_gateway_directory.confirmDispatch(run.tenant_id)) {
      return;
    }
    await gateway.resumeAdmission(run, wait, signal);
  }
}
