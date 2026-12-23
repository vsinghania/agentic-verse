import { setTimeout as delay } from 'node:timers/promises';

import { logger } from '../platform/logging/logger.js';
import type { TenantIdentityLookup } from '../tenant/tenant_identity_interface.js';
import type { RunDispatchInterface } from '../run/run_dispatch_interface.js';
import type { TaskGateway } from './task_gateway_interface.js';

const RECONCILE_BATCH_SIZE = 8;

export class Coordinator {
  private after_run: string | undefined;
  private readonly tenant_ids: string[];
  private next_tenant = 0;

  constructor(
    private readonly dispatch: RunDispatchInterface,
    private readonly gateways: ReadonlyMap<string, TaskGateway>,
    private readonly tenants: TenantIdentityLookup,
    private readonly poll_ms = 500,
  ) {
    this.tenant_ids = Array.from(gateways.keys());
  }

  async run(shutdown_signal: AbortSignal): Promise<void> {
    while (!shutdown_signal.aborted) {
      try {
        await this.poll(shutdown_signal);
      } catch {
        if (!shutdown_signal.aborted) {
          logger.warn('Coordinator poll failed');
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
    const gateway = this.gateways.get(tenant_id);
    if (!gateway) {
      return;
    }
    if ((await this.tenants.findActiveTenant(tenant_id))?.kind !== 'customer') {
      logger.warn({ tenant_id }, 'Mapped tenant was unavailable for dispatch');
      return;
    }
    const reservation = await this.dispatch.reserve(tenant_id);
    if (!reservation || !await this.dispatch.prepare(reservation) || signal.aborted) {
      return;
    }
    const outcome = await gateway.submitRun(reservation.run_id, signal);
    const result = await this.dispatch.finish(reservation, outcome);
    const fields = { tenant_id, run_id: reservation.run_id };
    if (result === 'association_conflict') {
      logger.warn(fields, 'El Capitan returned a different task from the bound task');
    } else if (outcome.kind !== 'accepted' && !signal.aborted) {
      logger.warn({ ...fields, outcome: outcome.kind }, 'El Capitan run submission did not confirm acceptance');
    }
  }

  private async reconcileBatch(signal: AbortSignal): Promise<void> {
    const rows = await this.dispatch.scanBoundRuns(this.tenant_ids, this.after_run, RECONCILE_BATCH_SIZE);
    for (const run of rows) {
      if (signal.aborted) {
        return;
      }
      const gateway = this.gateways.get(run.tenant_id);
      if (gateway) {
        try {
          const state = await gateway.observeTask(run.el_capitan_task_id, signal);
          if (state !== 'nonterminal') {
            const discrepancy = await this.dispatch.reconcile(run, state);
            if (discrepancy) {
              logger.warn({ run_id: run.id, tenant_id: run.tenant_id, state, discrepancy }, 'Run and task states diverged');
            }
          }
        } catch {
          if (!signal.aborted) {
            logger.warn({ run_id: run.id, tenant_id: run.tenant_id }, 'El Capitan task reconciliation failed');
          }
        }
      }
      this.after_run = run.id;
    }
    if (rows.length < RECONCILE_BATCH_SIZE) {
      this.after_run = undefined;
      const tenant_id = await this.dispatch.findUnmappedPending(this.tenant_ids);
      if (tenant_id) {
        logger.warn({ tenant_id }, 'Pending runs have no El Capitan tenant mapping');
      }
    }
  }
}
