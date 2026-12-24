import { and, count, eq, gt, inArray, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { JsonData } from '../../lib/json_data.js';
import type { PageQuery } from '../../lib/pagination.js';
import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';
import type { Invocation, InvocationKind, InvocationOutcome, InvocationStart, StreamBatch } from '../../runtime/invocation.types.js';
import type { AttemptOwner } from '../run.types.js';
import { agent_invocations, model_invocations, tool_invocations } from './invocation.schema.js';
import type { InvocationRepositoryInterface } from './invocation_repository_interface.js';
import { raw_run_events, run_attempts, run_events } from './run.schema.js';
import type { RunIdentity } from './run_repository_interface.js';

const tables = { agent: agent_invocations, model: model_invocations, tool: tool_invocations };
type InvocationTable = typeof tables[InvocationKind];

export class InvocationRepository implements InvocationRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async countStarts(run: RunIdentity): Promise<number> {
    const [row] = await this.connections.requireTransaction().select({ count: count() }).from(run_events).where(and(
      eq(run_events.tenant_id, run.tenant_id),
      eq(run_events.run_id, run.id),
      inArray(run_events.event_type, ['agent.started', 'tool.started', 'model.started']),
    ));
    if (!row) {
      throw new Error('Missing invocation history count');
    }
    return row.count;
  }

  async list(run: RunIdentity, kind: InvocationKind, page: PageQuery): Promise<Invocation[]> {
    const db = this.connections.getConnection();
    const table = tables[kind];
    const predicate = and(
      eq(table.tenant_id, run.tenant_id),
      eq(table.run_id, run.id),
      page.after ? gt(table.id, page.after) : undefined,
    );
    if (kind === 'model') {
      const rows = await db.select().from(model_invocations).where(predicate).orderBy(table.id).limit(page.limit + 1);
      return rows.map((row) => {
        const { input_tokens, output_tokens, total_tokens, ...model } = row;
        return this.decode({
          ...model,
          kind,
          usage: row.status === 'COMPLETED' || input_tokens !== null || output_tokens !== null || total_tokens !== null
            ? { input_tokens, output_tokens, total_tokens }
            : null,
        });
      });
    }
    if (kind === 'agent') {
      const rows = await db.select().from(agent_invocations).where(predicate).orderBy(table.id).limit(page.limit + 1);
      return rows.map((row) => this.decode({ ...row, kind, usage: null, response_id: null }));
    }
    const rows = await db.select().from(tool_invocations).where(predicate).orderBy(table.id).limit(page.limit + 1);
    return rows.map((row) => this.decode({ ...row, kind, usage: null, response_id: null }));
  }

  async start(owner: AttemptOwner, id: string, input: InvocationStart): Promise<void> {
    const db = this.connections.requireTransaction();
    if (!JsonData.isBounded(input.input, 128 * 1024)) {
      throw new Error('Invalid invocation input');
    }
    const identity = {
      id,
      tenant_id: owner.tenant_id,
      run_id: owner.run_id,
      attempt_id: owner.local_attempt_id,
      input: sql`${JSON.stringify(input.input)}::jsonb`,
    };
    if (input.kind === 'agent') {
      await db.insert(agent_invocations).values({
        ...input,
        ...identity,
        kind: input.parent_id ? 'delegation' : 'entry',
      });
      return;
    }
    if (!input.parent_id) {
      throw new Error('Missing invoking agent');
    }
    if (input.kind === 'tool') {
      await db.insert(tool_invocations).values({ ...input, ...identity, parent_id: input.parent_id });
    } else {
      await db.insert(model_invocations).values({ ...input, ...identity, parent_id: input.parent_id });
    }
  }

  async finish(owner: AttemptOwner, kind: InvocationKind, id: string, result: InvocationOutcome): Promise<void> {
    if (!JsonData.isBounded(result.output, 64 * 1024)) {
      throw new Error('Invalid invocation output');
    }
    const table = tables[kind];
    const values = {
      status: result.status,
      output: sql`${JSON.stringify(result.output)}::jsonb`,
      error: result.error ?? null,
      completed_at: sql`clock_timestamp()`,
      ...(kind === 'model' ? { response_id: result.response_id ?? null, ...result.usage } : {}),
    };
    const [row] = await this.connections.requireTransaction().update(table).set(values)
      .where(and(this.pending(table, owner.tenant_id, owner.run_id, owner.local_attempt_id), eq(table.id, id)))
      .returning({ id: table.id });
    if (!row) {
      throw new Error('Invocation is no longer active');
    }
  }

  async markUnknown(run: RunIdentity, attempt_id: string) {
    const db = this.connections.requireTransaction();
    const unknown: { id: string; kind: InvocationKind }[] = [];
    for (const kind of ['agent', 'model', 'tool'] as const) {
      const table = tables[kind];
      const rows = await db.update(table).set({ status: 'UNKNOWN', completed_at: sql`clock_timestamp()` })
        .where(this.pending(table, run.tenant_id, run.id, attempt_id)).returning({ id: table.id });
      for (const row of rows) {
        unknown.push({ id: row.id, kind });
      }
    }
    return unknown;
  }

  async appendRawBatch(owner: AttemptOwner, events: StreamBatch['events']): Promise<void> {
    if (!events.length) {
      return;
    }
    const db = this.connections.requireTransaction();
    const [row] = await db.update(run_attempts).set({
      next_raw_event_sequence: sql`${run_attempts.next_raw_event_sequence} + ${events.length}`,
    }).where(and(
      eq(run_attempts.tenant_id, owner.tenant_id),
      eq(run_attempts.run_id, owner.run_id),
      eq(run_attempts.id, owner.local_attempt_id),
      eq(run_attempts.status, 'RUNNING'),
    )).returning({ next: run_attempts.next_raw_event_sequence });
    if (!row) {
      throw new Error('Raw event allocation failed');
    }
    const first = row.next - BigInt(events.length);
    await db.insert(raw_run_events).values(events.map((event, index) => ({
      tenant_id: owner.tenant_id,
      attempt_id: owner.local_attempt_id,
      sequence: first + BigInt(index),
      runtime: 'openai_agents' as const,
      ...event,
    })));
  }

  private pending(table: InvocationTable, tenant_id: string, run_id: string, attempt_id: string) {
    return and(
      eq(table.tenant_id, tenant_id),
      eq(table.run_id, run_id),
      eq(table.attempt_id, attempt_id),
      eq(table.status, 'STARTED'),
    );
  }

  private decode(row: Invocation & { tenant_id: string; run_id: string }): Invocation {
    const { tenant_id: _tenant, run_id: _run, ...record } = row;
    if (!JsonData.isBounded(record.input, 128 * 1024) || !JsonData.isBounded(record.output, 64 * 1024)) {
      throw new Error('Invalid invocation payload');
    }
    return record;
  }
}
