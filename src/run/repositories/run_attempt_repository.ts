import { and, eq, gt, lte, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { execution_json } from '../../lib/execution_json.schemas.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';
import { run_error } from '../run.schemas.js';
import type { AttemptIdentity, AttemptPage, AttemptView, RunError } from '../run.types.js';
import { InvocationRepository } from './invocation_repository.js';
import { raw_run_events, run_attempts } from './run.schema.js';
import type { RunAttemptRepositoryInterface, RunIdentity, RunRepositoryInterface } from './run_repository_interface.js';

export class RunAttemptRepository implements RunAttemptRepositoryInterface {
  readonly invocations: InvocationRepository;

  constructor(
    private readonly connections: ConnectionProviderInterface<NodePgDatabase>,
    private readonly runs: RunRepositoryInterface,
  ) {
    this.invocations = new InvocationRepository(connections);
  }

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
      el_capitan_attempt_id: identity.attempt_id,
      fencing_token: identity.fencing_token,
      worker_id: identity.worker_id,
    }).onConflictDoNothing({
      target: [run_attempts.tenant_id, run_attempts.el_capitan_attempt_id],
    }).returning();
    return row && this.decodeAttempt(row);
  }

  async finishAttempt(
    run: RunIdentity,
    attempt_id: string,
    outcome: { status: 'SUCCEEDED'; usage?: JsonValue } | { status: 'FAILED'; error: RunError } | { status: 'ABANDONED' },
  ): Promise<void> {
    const [changed] = await this.connections.requireTransaction().update(run_attempts)
      .set({ ...outcome, completed_at: sql`now()` })
      .where(and(this.ownedAttempt(run, attempt_id), eq(run_attempts.status, 'RUNNING')))
      .returning({ id: run_attempts.id });
    if (!changed) {
      throw new Error('Running attempt update returned no row');
    }
    if (outcome.status !== 'SUCCEEDED') {
      const unknown = await this.invocations.markUnknown(run, attempt_id);
      for (const row of unknown) {
        await this.runs.appendRunEvent(run, `${row.kind}.unknown`, attempt_id, undefined, { id: row.id });
      }
    }
  }

  async appendRawEvent(
    run: RunIdentity,
    attempt_id: string,
    event: { runtime: 'openai_agents' | 'codex'; event_type: string; payload: JsonValue },
  ): Promise<boolean> {
    const transaction = this.connections.requireTransaction();
    const [row] = await transaction.update(run_attempts)
      .set({ next_raw_event_sequence: sql`${run_attempts.next_raw_event_sequence} + 1` })
      .where(and(
        this.ownedAttempt(run, attempt_id),
        eq(run_attempts.status, 'RUNNING'),
        lte(run_attempts.next_raw_event_sequence, 256n),
      )).returning({ next: run_attempts.next_raw_event_sequence });
    if (!row) {
      return false;
    }
    await transaction.insert(raw_run_events).values({
      tenant_id: run.tenant_id,
      attempt_id,
      sequence: row.next - 1n,
      ...event,
      payload: sql`${JSON.stringify(event.payload)}::jsonb`,
    });
    return true;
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
