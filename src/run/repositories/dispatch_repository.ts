import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, notInArray, or, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { Id } from '../../lib/id.js';
import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';
import { submission_policy } from '../run.schemas.js';
import type { DispatchReservation, SubmissionPolicy } from '../run.types.js';
import { dispatch_outbox, runs } from './run.schema.js';
import type { DispatchRejection, DispatchRepositoryInterface, DispatchRetryReason } from './dispatch_repository_interface.js';

export class DispatchRepository implements DispatchRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async findUnmappedPending(tenant_ids: string[]): Promise<string | undefined> {
    const [row] = await this.connections.getConnection().select({ tenant_id: dispatch_outbox.tenant_id })
      .from(dispatch_outbox).innerJoin(runs, and(
        eq(runs.tenant_id, dispatch_outbox.tenant_id), eq(runs.id, dispatch_outbox.run_id),
      )).where(and(
        eq(dispatch_outbox.status, 'PENDING'),
        inArray(runs.status, ['QUEUED', 'RUNNING', 'RETRYING']),
        notInArray(dispatch_outbox.tenant_id, tenant_ids),
      )).limit(1);
    return row?.tenant_id;
  }

  async enqueue(tenant_id: string, run_id: string, policy: SubmissionPolicy): Promise<void> {
    await this.connections.requireTransaction().insert(dispatch_outbox).values({ tenant_id, run_id, policy });
  }

  async reserve(tenant_id: string, lease_ms: number): Promise<DispatchReservation | undefined> {
    const transaction = this.connections.requireTransaction();
    const [candidate] = await transaction.select({
      id: dispatch_outbox.id,
      run_id: dispatch_outbox.run_id,
      policy: dispatch_outbox.policy,
      prepared_count: dispatch_outbox.attempt_count,
    }).from(dispatch_outbox).innerJoin(runs, and(
      eq(runs.tenant_id, dispatch_outbox.tenant_id),
      eq(runs.id, dispatch_outbox.run_id),
    )).where(and(
      eq(dispatch_outbox.tenant_id, tenant_id),
      eq(dispatch_outbox.status, 'PENDING'),
      eq(runs.source, 'api'),
      or(inArray(runs.status, ['QUEUED', 'RUNNING', 'RETRYING']), isNotNull(runs.el_capitan_task_id)),
      lte(dispatch_outbox.next_attempt_at, sql`clock_timestamp()`),
      or(isNull(dispatch_outbox.reserved_until), lte(dispatch_outbox.reserved_until, sql`clock_timestamp()`)),
    )).orderBy(asc(dispatch_outbox.next_attempt_at), asc(dispatch_outbox.id)).limit(1)
      .for('update', { of: dispatch_outbox, skipLocked: true });
    if (!candidate) {
      return undefined;
    }
    const reservation_id = Id.generate();
    await transaction.update(dispatch_outbox).set({
      reservation_id,
      reserved_until: sql`clock_timestamp() + ${lease_ms} * interval '1 millisecond'`,
      updated_at: sql`now()`,
    }).where(and(eq(dispatch_outbox.tenant_id, tenant_id), eq(dispatch_outbox.id, candidate.id)));
    const { task_timeout_ms, ...policy } = submission_policy.parse(candidate.policy);
    return {
      ...candidate,
      policy: task_timeout_ms === undefined ? policy : { ...policy, task_timeout_ms },
      tenant_id,
      reservation_id,
    };
  }

  async lockReservation(reservation: DispatchReservation, expected_prepared_count: number): Promise<boolean> {
    const [row] = await this.connections.requireTransaction().select({ id: dispatch_outbox.id }).from(dispatch_outbox)
      .where(and(
        this.matchesReservation(reservation),
        eq(dispatch_outbox.attempt_count, expected_prepared_count),
        gt(dispatch_outbox.reserved_until, sql`clock_timestamp()`),
      ))
      .for('update');
    return row !== undefined;
  }

  async countPreparedSubmission(reservation: DispatchReservation): Promise<void> {
    const [row] = await this.connections.requireTransaction().update(dispatch_outbox).set({
      attempt_count: reservation.prepared_count + 1,
      updated_at: sql`now()`,
    }).where(and(
      this.matchesReservation(reservation),
      eq(dispatch_outbox.attempt_count, reservation.prepared_count),
    )).returning({ id: dispatch_outbox.id });
    if (!row) {
      throw new Error('Locked dispatch reservation preparation did not update its count');
    }
  }

  async markDispatched(reservation: DispatchReservation, association_conflict: boolean): Promise<void> {
    await this.release(reservation, {
      status: 'DISPATCHED',
      last_error: association_conflict ? 'task_association_conflict' : null,
    });
  }

  async defer(reservation: DispatchReservation, delay_ms: number, reason: DispatchRetryReason): Promise<void> {
    await this.release(reservation, {
      next_attempt_at: sql`clock_timestamp() + ${delay_ms} * interval '1 millisecond'`,
      last_error: reason,
    });
  }

  async markRejected(reservation: DispatchReservation, reason: DispatchRejection): Promise<void> {
    await this.release(reservation, { last_error: reason });
  }

  private async release(
    reservation: DispatchReservation,
    values: { status?: 'DISPATCHED'; last_error: string | null; next_attempt_at?: ReturnType<typeof sql> },
  ): Promise<void> {
    const [row] = await this.connections.requireTransaction().update(dispatch_outbox).set({
      ...values,
      reservation_id: null,
      reserved_until: null,
      updated_at: sql`now()`,
    }).where(this.matchesReservation(reservation)).returning({ id: dispatch_outbox.id });
    if (!row) {
      throw new Error('Locked dispatch reservation update returned no row');
    }
  }

  private matchesReservation(reservation: DispatchReservation) {
    return and(
      eq(dispatch_outbox.id, reservation.id),
      eq(dispatch_outbox.tenant_id, reservation.tenant_id),
      eq(dispatch_outbox.run_id, reservation.run_id),
      eq(dispatch_outbox.reservation_id, reservation.reservation_id),
      eq(dispatch_outbox.status, 'PENDING'),
    );
  }
}
