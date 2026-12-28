import { setTimeout as delay } from 'node:timers/promises';

import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';

import { logger } from '../platform/logging/logger.js';
import type { TenantIdentityLookup } from '../tenant/tenant_identity_interface.js';
import type { BoundRun, DispatchReservation } from '../run/run.types.js';
import type { RunDispatchInterface } from '../run/run_dispatch_interface.js';
import type { AdmissionWait, TaskGateway } from './task_gateway_interface.js';

const RECONCILE_BATCH_SIZE = 8;

export class Coordinator {
  private readonly after_queued = new Map<string, string | undefined>();
  private after_run: string | undefined;
  private readonly tenant_ids: string[];
  private next_tenant = 0;

  constructor(
    private readonly run_dispatch_service: RunDispatchInterface,
    private readonly task_gateways: ReadonlyMap<string, TaskGateway>,
    private readonly tenant_identity_lookup: TenantIdentityLookup,
    private readonly poll_ms = 500,
  ) {
    this.tenant_ids = Array.from(task_gateways.keys());
  }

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
    const tenant_id = this.tenant_ids[this.next_tenant];
    this.next_tenant = (this.next_tenant + 1) % this.tenant_ids.length;
    if (tenant_id && !signal.aborted) {
      await this.dispatchNext(tenant_id, signal);
    }
    if (!signal.aborted) {
      await this.reconcileBatch(signal);
    }
  }

  private async dispatchNext(tenant_id: string, signal: AbortSignal): Promise<void> {
    const gateway = this.task_gateways.get(tenant_id);
    if (!gateway || !await this.isTenantEligible(tenant_id)) {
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

    const tracer = trace.getTracer('agenticverse.coordinator');
    await tracer.startActiveSpan('run.dispatch', (span) => this.submitPrepared(reservation, gateway, signal, span));
  }

  private async isTenantEligible(tenant_id: string): Promise<boolean> {
    const tenant = await this.tenant_identity_lookup.findActiveTenant(tenant_id);
    if (tenant?.kind === 'customer') {
      return true;
    }
    logger.warn({ tenant_id }, 'Mapped tenant was unavailable for dispatch');
    return false;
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
    const rows = await this.run_dispatch_service.scanBoundRuns(this.tenant_ids, this.after_run, RECONCILE_BATCH_SIZE);
    const tracer = trace.getTracer('agenticverse.coordinator');
    for (const run of rows) {
      if (signal.aborted) {
        return;
      }
      const gateway = this.task_gateways.get(run.tenant_id);
      if (gateway) {
        await tracer.startActiveSpan('run.reconcile', (span) => this.reconcileRun(run, gateway, signal, span));
      }
      this.after_run = run.id;
    }
    if (rows.length < RECONCILE_BATCH_SIZE) {
      this.after_run = undefined;
      const tenant_id = await this.run_dispatch_service.findUnmappedPending(this.tenant_ids);
      if (tenant_id) {
        logger.warn({ tenant_id }, 'Pending runs have no El Capitan tenant mapping');
      }
    }
  }

  private async reconcileRun(
    run: BoundRun,
    gateway: TaskGateway,
    signal: AbortSignal,
    span: Span,
  ): Promise<void> {
    const fields = { run_id: run.id, tenant_id: run.tenant_id, task_id: run.el_capitan_task_id };
    try {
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

  // The local slot is reserved first. A lost resume is repeated with the same key on a later poll.
  private async resumeSuspendedRun(
    run: BoundRun,
    wait: AdmissionWait,
    gateway: TaskGateway,
    signal: AbortSignal,
  ): Promise<void> {
    if (!gateway.resumeAdmission || !await this.run_dispatch_service.reserveWaitingRun(run)) {
      return;
    }
    signal.throwIfAborted();
    await gateway.resumeAdmission(run, wait, signal);
  }
}
