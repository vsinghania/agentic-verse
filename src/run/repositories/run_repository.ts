import { and, eq, gt, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { AgentManifest } from '../../agent/agent.schemas.js';
import type { PinnedGraph } from '../../agent/agent.types.js';
import { ConflictError } from '../../lib/app_error.js';
import { execution_json } from '../../lib/execution_json.schemas.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { PageQuery } from '../../lib/pagination.js';
import { PostgresError } from '../../platform/database/postgres_error.js';
import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';
import { run_error } from '../run.schemas.js';
import type { BoundRun, RunDetail, RunError, RunEventType, RunRecord, RunView, TaskTerminalStatus } from '../run.types.js';
import { dispatch_outbox, run_events, runs } from './run.schema.js';
import type { LockedRun, NewRun, RunIdentity, RunRepositoryInterface } from './run_repository_interface.js';

const run_projection = {
  id: runs.id,
  subject_id: runs.subject_id,
  source: runs.source,
  status: runs.status,
  entry_node_id: runs.entry_node_id,
  final_node_id: runs.final_node_id,
  output: runs.output,
  el_capitan_task_id: runs.el_capitan_task_id,
  el_capitan_workflow_run_id: runs.el_capitan_workflow_run_id,
  error: runs.error,
  created_at: runs.created_at,
  updated_at: runs.updated_at,
  started_at: runs.started_at,
  completed_at: runs.completed_at,
};

export class RunRepository implements RunRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async findRun(tenant_id: string, id: string) {
    const [row] = await this.connections.getConnection().select(run_projection).from(runs)
      .where(this.ownedRun({ tenant_id, id }));
    return row && this.decodeView(row);
  }

  async findRunDetail(tenant_id: string, id: string): Promise<RunDetail | undefined> {
    const [row] = await this.connections.getConnection().select({
      ...run_projection,
      pinned_graph: runs.pinned_graph,
      input: runs.input,
      el_capitan_terminal_status: runs.el_capitan_terminal_status,
    }).from(runs).where(this.ownedRun({ tenant_id, id }));
    if (!row) {
      return undefined;
    }
    const { pinned_graph, input, el_capitan_terminal_status, ...run } = row;
    const graph = this.decodeGraph(pinned_graph, run);
    const entry = graph.nodes.find((node) => node.node_id === graph.entry_node_id);
    if (!entry) {
      throw new Error('Missing stored entry node');
    }
    return {
      ...this.decodeView(run),
      input: execution_json.parse(input),
      entry_agent_id: entry.agent_id,
      entry_agent_version_id: entry.agent_version_id,
      entry_agent_version: entry.version,
      el_capitan_terminal_status,
    };
  }

  async findRunByKey(tenant_id: string, key: string) {
    const [row] = await this.connections.getConnection().select({ ...run_projection, request_hash: runs.request_hash })
      .from(runs).where(and(eq(runs.tenant_id, tenant_id), eq(runs.idempotency_key, key)));
    if (!row) {
      return undefined;
    }
    const { request_hash, ...run } = row;
    return { run: this.decodeView(run), request_hash };
  }

  async findRunByTask(tenant_id: string, task_id: string) {
    const [row] = await this.connections.getConnection().select(run_projection).from(runs)
      .where(and(eq(runs.tenant_id, tenant_id), eq(runs.el_capitan_task_id, task_id)));
    return row && this.decodeView(row);
  }

  async listRuns(tenant_id: string, page: PageQuery) {
    const rows = await this.connections.getConnection().select(run_projection).from(runs).where(and(
      eq(runs.tenant_id, tenant_id),
      page.after ? gt(runs.id, page.after) : undefined,
    )).orderBy(runs.id).limit(page.limit + 1);
    return rows.map((row) => this.decodeView(row));
  }

  async listBoundRuns(tenant_ids: string[], after: string | undefined, limit: number): Promise<BoundRun[]> {
    const rows = await this.connections.getConnection().select({
      id: runs.id,
      tenant_id: runs.tenant_id,
      el_capitan_task_id: runs.el_capitan_task_id,
      status: runs.status,
      active_attempt_id: runs.active_attempt_id,
    }).from(runs).leftJoin(dispatch_outbox, and(
      eq(dispatch_outbox.tenant_id, runs.tenant_id),
      eq(dispatch_outbox.run_id, runs.id),
    )).where(and(
      inArray(runs.tenant_id, tenant_ids),
      isNotNull(runs.el_capitan_task_id),
      isNull(runs.el_capitan_terminal_status),
      or(eq(runs.source, 'el_capitan'), eq(dispatch_outbox.status, 'DISPATCHED')),
      after ? gt(runs.id, after) : undefined,
    )).orderBy(runs.id).limit(limit);
    const result: BoundRun[] = [];
    for (const row of rows) {
      if (row.el_capitan_task_id) {
        result.push({ ...row, el_capitan_task_id: row.el_capitan_task_id });
      }
    }
    return result;
  }

  async lockRunState(tenant_id: string, id: string): Promise<LockedRun | undefined> {
    const [run] = await this.connections.requireTransaction().select({
      id: runs.id,
      tenant_id: runs.tenant_id,
      status: runs.status,
      source: runs.source,
      active_attempt_id: runs.active_attempt_id,
      el_capitan_task_id: runs.el_capitan_task_id,
      el_capitan_terminal_status: runs.el_capitan_terminal_status,
    }).from(runs).where(this.ownedRun({ tenant_id, id })).for('no key update');
    return run;
  }

  async lockRun(tenant_id: string, id: string): Promise<RunRecord | undefined> {
    const [row] = await this.connections.requireTransaction().select({
      ...run_projection,
      tenant_id: runs.tenant_id,
      pinned_graph: runs.pinned_graph,
      input: runs.input,
      active_attempt_id: runs.active_attempt_id,
      request_hash: runs.request_hash,
    }).from(runs).where(this.ownedRun({ tenant_id, id })).for('no key update');
    if (!row) {
      return undefined;
    }
    const { pinned_graph, input, active_attempt_id, request_hash, tenant_id: owner, ...run } = row;
    const graph = this.decodeGraph(pinned_graph, run);
    return {
      ...this.decodeView(run),
      graph,
      input: execution_json.parse(input),
      active_attempt_id,
      request_hash,
      tenant_id: owner,
    };
  }

  async createRun(input: NewRun): Promise<RunView> {
    const { graph, ...record } = input;
    const [row] = await this.connections.requireTransaction().insert(runs).values({
      ...record,
      pinned_graph: graph,
      entry_node_id: graph.entry_node_id,
      input: sql`${JSON.stringify(input.input)}::jsonb`,
    }).returning(run_projection);
    if (!row) {
      throw new Error('Run creation returned no row');
    }
    return this.decodeView(row);
  }

  async bindTask(run: RunIdentity, task_id: string): Promise<void> {
    try {
      const [changed] = await this.connections.requireTransaction().update(runs)
        .set({ el_capitan_task_id: task_id, updated_at: sql`now()` })
        .where(and(this.ownedRun(run), or(isNull(runs.el_capitan_task_id), eq(runs.el_capitan_task_id, task_id))))
        .returning({ id: runs.id });
      if (!changed) {
        throw new ConflictError('Run is already bound to another task');
      }
    } catch (error) {
      if (PostgresError.isConstraint(error, '23505', 'runs_tenant_task')) {
        throw new ConflictError('Task is already bound to another run', { cause: error });
      }
      throw error;
    }
  }

  async recordTerminalObservation(run: LockedRun, status: TaskTerminalStatus): Promise<void> {
    if (!run.el_capitan_task_id) {
      throw new Error('Run has no bound El Capitan task');
    }
    const [observed] = await this.connections.requireTransaction().update(runs)
      .set({ el_capitan_terminal_status: status, updated_at: sql`now()` })
      .where(and(
        this.ownedRun(run),
        eq(runs.el_capitan_task_id, run.el_capitan_task_id),
        isNull(runs.el_capitan_terminal_status),
      )).returning({ id: runs.id });
    if (!observed) {
      throw new Error('Locked run terminal observation was not recorded');
    }
  }

  async startRun(run: RunIdentity, attempt_id: string): Promise<void> {
    await this.updateRun(run, {
      status: 'RUNNING',
      active_attempt_id: attempt_id,
      started_at: sql`coalesce(${runs.started_at}, now())`,
    });
  }

  async retryRun(run: RunIdentity): Promise<void> {
    await this.updateRun(run, { status: 'RETRYING' });
  }

  async failRun(run: RunIdentity, error: RunError): Promise<void> {
    await this.updateRun(run, { status: 'FAILED', error, completed_at: sql`now()` });
  }

  async succeedRun(run: RunIdentity, output: JsonValue, final_node_id: string): Promise<void> {
    await this.updateRun(run, {
      status: 'SUCCEEDED',
      output: sql`${JSON.stringify(output)}::jsonb`,
      final_node_id,
      completed_at: sql`now()`,
    });
  }

  async listEvents(tenant_id: string, id: string, after: bigint, limit: number) {
    const rows = await this.connections.getConnection().select({
      sequence: run_events.sequence,
      attempt_id: run_events.attempt_id,
      event_type: run_events.event_type,
      payload: run_events.payload,
    }).from(run_events).where(and(
      eq(run_events.tenant_id, tenant_id),
      eq(run_events.run_id, id),
      gt(run_events.sequence, after),
    )).orderBy(run_events.sequence).limit(limit);
    return rows.map((row) => ({
      ...row,
      sequence: row.sequence.toString(),
      payload: execution_json.parse(row.payload),
    }));
  }

  async appendRunEvent(
    run: RunIdentity,
    event_type: RunEventType,
    attempt_id?: string,
    error_code?: RunError['code'],
    payload: JsonValue = {},
  ): Promise<void> {
    const transaction = this.connections.requireTransaction();
    const [row] = await transaction.update(runs).set({ next_event_sequence: sql`${runs.next_event_sequence} + 1` })
      .where(this.ownedRun(run)).returning({ next: runs.next_event_sequence });
    if (!row) {
      throw new Error('Run event sequence allocation failed');
    }
    await transaction.insert(run_events).values({
      tenant_id: run.tenant_id,
      run_id: run.id,
      attempt_id,
      event_type,
      sequence: row.next - 1n,
      payload: error_code ? { error_code } : payload,
    });
  }

  private async updateRun(run: RunIdentity, update: PgUpdateSetSource<typeof runs>) {
    const [changed] = await this.connections.requireTransaction().update(runs)
      .set({ ...update, updated_at: sql`now()` }).where(this.ownedRun(run)).returning({ id: runs.id });
    if (!changed) {
      throw new Error('Locked run update returned no row');
    }
  }

  private ownedRun(run: RunIdentity) {
    return and(eq(runs.tenant_id, run.tenant_id), eq(runs.id, run.id));
  }

  private decodeGraph(input: unknown, run: Pick<RunView, 'entry_node_id' | 'final_node_id'>): PinnedGraph {
    const graph = AgentManifest.decodePinnedGraph(input);
    if (graph.entry_node_id !== run.entry_node_id ||
        run.final_node_id !== null && !graph.nodes.some((node) => node.node_id === run.final_node_id)) {
      throw new Error('Invalid stored run node references');
    }
    return graph;
  }

  private decodeView(row: Omit<RunView, 'error' | 'output'> & { error: unknown; output: unknown }): RunView {
    return { ...row, output: execution_json.parse(row.output), error: run_error.nullable().parse(row.error) };
  }
}
