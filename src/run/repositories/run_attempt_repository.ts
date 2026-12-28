import { and, eq, gt, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { execution_json } from '../../lib/execution_json.schemas.js';
import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';
import { run_error } from '../run.schemas.js';
import type { AttemptIdentity, AttemptOutcome, AttemptPage, AttemptView, RawEventBatch } from '../run.types.js';
import { raw_run_events, run_attempts } from './run.schema.js';
import type { RunAttemptRepositoryInterface, RunIdentity } from './run_repository_interface.js';

const MAX_RAW_EVENTS = 256;

export class RunAttemptRepository implements RunAttemptRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async listAttempts(tenant_id: string, run_id: string, page: AttemptPage) {
    const rows = await this.connections.getConnection().select().from(run_attempts).where(and(
      this.ownedAttempt({ tenant_id, id: run_id }),
      page.after === undefined ? undefined : gt(run_attempts.attempt_number, page.after),
    )).orderBy(run_attempts.attempt_number).limit(page.limit + 1);
    return rows.map((row) => this.decodeAttempt(row));
  }

  async findAttempt(run: RunIdentity, id: string) {
    const [row] = await this.connections.getConnection().select().from(run_attempts)
      .where(this.ownedAttempt(run, id));
    return row && this.decodeAttempt(row);
  }

  async findEngineAttempt(tenant_id: string, attempt_id: string) {
    const [row] = await this.connections.getConnection().select({ id: run_attempts.id }).from(run_attempts)
      .where(and(eq(run_attempts.tenant_id, tenant_id), eq(run_attempts.el_capitan_attempt_id, attempt_id)));
    return row;
  }

  async createAttempt(run: RunIdentity, identity: AttemptIdentity, ordinal: number) {
    const [row] = await this.connections.requireTransaction().insert(run_attempts).values({
      tenant_id: run.tenant_id,
      run_id: run.id,
      attempt_number: ordinal,
      el_capitan_attempt_id: identity.el_capitan_attempt_id,
      fencing_token: identity.fencing_token,
      worker_id: identity.worker_id,
    }).onConflictDoNothing({
      target: [run_attempts.tenant_id, run_attempts.el_capitan_attempt_id],
    }).returning();
    return row && this.decodeAttempt(row);
  }

  async finishAttempt(run: RunIdentity, attempt_id: string, outcome: AttemptOutcome): Promise<void> {
    const [changed] = await this.connections.requireTransaction().update(run_attempts)
      .set({ ...outcome, completed_at: sql`now()` })
      .where(and(this.ownedAttempt(run, attempt_id), eq(run_attempts.status, 'RUNNING')))
      .returning({ id: run_attempts.id });
    if (!changed) {
      throw new Error('Running attempt update returned no row');
    }
  }

  async appendRawEvents(run: RunIdentity, attempt_id: string, batch: RawEventBatch): Promise<void> {
    if (!batch.events.length) {
      return;
    }
    const transaction = this.connections.requireTransaction();
    const running = and(this.ownedAttempt(run, attempt_id), eq(run_attempts.status, 'RUNNING'));
    const [attempt] = await transaction.select({ next: run_attempts.next_raw_event_sequence }).from(run_attempts)
      .where(running).for('no key update');
    if (!attempt) {
      throw new Error('Raw event allocation found no running attempt');
    }

    // Raw events are best-effort diagnostics. A full attempt drops the rest without failing the execution.
    const remaining = Math.max(0, MAX_RAW_EVENTS + 1 - Number(attempt.next));
    const retained = batch.events.slice(0, remaining);
    if (!retained.length) {
      return;
    }
    await transaction.update(run_attempts)
      .set({ next_raw_event_sequence: attempt.next + BigInt(retained.length) }).where(running);
    await transaction.insert(raw_run_events).values(retained.map((event, index) => ({
      tenant_id: run.tenant_id,
      attempt_id,
      sequence: attempt.next + BigInt(index),
      runtime: batch.runtime,
      event_type: event.event_type,
      payload: sql`${JSON.stringify(event.payload)}::jsonb`,
    })));
  }

  private ownedAttempt(run: RunIdentity, attempt_id?: string) {
    return and(eq(run_attempts.tenant_id, run.tenant_id), eq(run_attempts.run_id, run.id),
      attempt_id ? eq(run_attempts.id, attempt_id) : undefined);
  }

  private decodeAttempt(row: typeof run_attempts.$inferSelect): AttemptView {
    const { tenant_id: _tenant, run_id: _run, next_raw_event_sequence: _sequence, ...attempt } = row;
    return { ...attempt, usage: execution_json.parse(row.usage), error: run_error.nullable().parse(row.error) };
  }
}
