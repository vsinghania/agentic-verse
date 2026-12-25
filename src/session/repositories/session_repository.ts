import { and, eq, getTableColumns, gt, isNull, sql, type SQL } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core';

import { AgentManifest } from '../../agent/agent.schemas.js';
import type { PageQuery } from '../../lib/pagination.js';
import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';
import type { LockedSession, NewSession, SessionIdentity, SessionView } from '../session.types.js';
import { sessions } from './session.schema.js';
import type { SessionRepositoryInterface } from './session_repository_interface.js';

export class SessionRepository implements SessionRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async create(input: NewSession) {
    const { graph, ...record } = input;
    const [row] = await this.connections.requireTransaction().insert(sessions).values({
      ...record,
      pinned_graph: graph,
      entry_node_id: graph.entry_node_id,
    }).returning();
    if (!row) {
      throw new Error('Session creation returned no row');
    }
    return this.decodeView(row);
  }

  async find(identity: SessionIdentity) {
    const [row] = await this.connections.getConnection().select().from(sessions).where(this.owned(identity));
    return row && this.decodeView(row);
  }

  async list(tenant_id: string, page: PageQuery) {
    const rows = await this.connections.getConnection().select().from(sessions).where(and(
      eq(sessions.tenant_id, tenant_id),
      page.after ? gt(sessions.id, page.after) : undefined,
    )).orderBy(sessions.id).limit(page.limit + 1);
    return rows.map((row) => this.decodeView(row));
  }

  async lock(identity: SessionIdentity) {
    const { pinned_graph: _graph, ...state } = getTableColumns(sessions);
    const [row] = await this.connections.requireTransaction().select(state).from(sessions)
      .where(this.owned(identity)).for('no key update');
    return row;
  }

  async advanceSequence(session: LockedSession) {
    await this.update(session, { next_run_sequence: session.next_run_sequence + 1n });
  }

  async activate(session: LockedSession, run_id: string) {
    const [row] = await this.connections.requireTransaction().update(sessions)
      .set({ active_run_id: run_id, updated_at: sql`now()` })
      .where(and(this.owned(session), eq(sessions.status, 'OPEN'), isNull(sessions.active_run_id)))
      .returning({ graph: sessions.pinned_graph });
    if (!row) {
      throw new Error('Session slot was unavailable');
    }
    return AgentManifest.decodePinnedGraph(row.graph);
  }

  async finish(identity: SessionIdentity, run_id: string, final_node_id: string | null) {
    const changes: PgUpdateSetSource<typeof sessions> = final_node_id === null
      ? { status: 'PAUSED', paused_by_run_id: run_id }
      : { last_active_node_id: final_node_id };
    await this.update(identity, { ...changes, active_run_id: null }, eq(sessions.active_run_id, run_id));
  }

  async reopen(session: LockedSession) {
    await this.update(session, { status: 'OPEN', paused_by_run_id: null });
  }

  private async update(identity: SessionIdentity, changes: PgUpdateSetSource<typeof sessions>, guard?: SQL) {
    const [row] = await this.connections.requireTransaction().update(sessions)
      .set({ ...changes, updated_at: sql`now()` }).where(and(this.owned(identity), guard)).returning({ id: sessions.id });
    if (!row) {
      throw new Error('Locked session update failed');
    }
  }

  private owned(identity: SessionIdentity) {
    return and(eq(sessions.tenant_id, identity.tenant_id), eq(sessions.id, identity.id));
  }

  private decodeView(row: typeof sessions.$inferSelect): SessionView {
    const { tenant_id: _tenant, next_run_sequence: _sequence, pinned_graph, ...state } = row;
    const graph = AgentManifest.decodePinnedGraph(pinned_graph);
    const entry = graph.nodes.find((node) => node.node_id === state.entry_node_id);
    if (!entry || graph.entry_node_id !== state.entry_node_id) {
      throw new Error('Invalid stored session entry');
    }
    return {
      ...state,
      entry_agent_id: entry.agent_id,
      entry_agent_version_id: entry.agent_version_id,
      entry_agent_version: entry.version,
    };
  }
}
