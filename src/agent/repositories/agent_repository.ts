import { and, eq, gt, max, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import type { ConnectionProviderInterface } from '../../platform/transaction/transaction_interface.js';

import type { Page, PageQuery } from '../../lib/pagination.js';
import { tenants } from '../../tenant/repositories/tenant.schema.js';
import { AgentManifest } from '../agent.schemas.js';
import type { AgentUpdate, AgentVersion, VersionPage } from '../agent.types.js';
import { agents, agent_versions } from './agent.schema.js';
import type {
  AgentRepositoryInterface, NewAgent, NewAgentVersion,
} from './agent_repository_interface.js';

export class AgentRepository implements AgentRepositoryInterface {
  constructor(private readonly connections: ConnectionProviderInterface<NodePgDatabase>) {}

  async findPlatformTenant() {
    const [platform] = await this.connections.getConnection().select({ id: tenants.id }).from(tenants)
      .where(and(eq(tenants.kind, 'platform'), eq(tenants.status, 'active')));
    return platform?.id;
  }

  async findAgent(tenant_id: string, id: string) {
    const [agent] = await this.connections.getConnection().select().from(agents).where(and(eq(agents.tenant_id, tenant_id), eq(agents.id, id)));
    return agent;
  }

  async findImportedAgent(tenant_id: string, source_agent_id: string) {
    const [agent] = await this.connections.getConnection().select().from(agents).where(and(
      eq(agents.tenant_id, tenant_id), eq(agents.source_agent_id, source_agent_id),
    ));
    return agent;
  }

  async listAgents(tenant_id: string, page: PageQuery, active_only = false) {
    return this.connections.getConnection().select().from(agents).where(and(
      eq(agents.tenant_id, tenant_id),
      active_only ? eq(agents.status, 'active') : undefined,
      page.after ? gt(agents.id, page.after) : undefined,
    )).orderBy(agents.id).limit(page.limit + 1);
  }

  async createAgent(input: NewAgent) {
    const [agent] = await this.connections.getConnection().insert(agents).values(input).returning();
    if (!agent) {
      throw new Error('Agent creation returned no row');
    }
    return agent;
  }

  async updateAgent(tenant_id: string, id: string, patch: AgentUpdate) {
    const [agent] = await this.connections.getConnection().update(agents).set({ ...patch, updated_at: sql`now()` })
      .where(and(eq(agents.tenant_id, tenant_id), eq(agents.id, id))).returning();
    return agent;
  }

  async setDefaultVersion(tenant_id: string, id: string, version_id: string) {
    const [agent] = await this.connections.getConnection().update(agents).set({
      default_version_id: version_id,
      updated_at: sql`now()`,
    }).where(and(eq(agents.tenant_id, tenant_id), eq(agents.id, id))).returning();
    if (!agent) {
      throw new Error('Agent default update returned no row');
    }
    return agent;
  }

  async findVersion(tenant_id: string, agent_id: string, ordinal: number) {
    const [version] = await this.connections.getConnection().select().from(agent_versions).where(and(
      eq(agent_versions.tenant_id, tenant_id),
      eq(agent_versions.agent_id, agent_id),
      eq(agent_versions.version, ordinal),
    ));
    return version && this.decodeVersion(version);
  }

  async findVersionById(tenant_id: string, agent_id: string, id: string) {
    const [version] = await this.connections.getConnection().select().from(agent_versions).where(and(
      eq(agent_versions.tenant_id, tenant_id),
      eq(agent_versions.agent_id, agent_id),
      eq(agent_versions.id, id),
    ));
    return version && this.decodeVersion(version);
  }

  async findImportedVersion(tenant_id: string, agent_id: string, source_version_id: string) {
    const [version] = await this.connections.getConnection().select({ id: agent_versions.id, version: agent_versions.version }).from(agent_versions).where(and(
      eq(agent_versions.tenant_id, tenant_id),
      eq(agent_versions.agent_id, agent_id),
      eq(agent_versions.source_agent_version_id, source_version_id),
    ));
    return version;
  }

  async highestImportedSourceOrdinal(tenant_id: string, agent_id: string, platform_id: string) {
    const source = alias(agent_versions, 'source_versions');
    const [result] = await this.connections.getConnection().select({ ordinal: max(source.version) }).from(agent_versions)
      .innerJoin(source, eq(agent_versions.source_agent_version_id, source.id)).where(and(
        eq(agent_versions.tenant_id, tenant_id),
        eq(agent_versions.agent_id, agent_id),
        eq(source.tenant_id, platform_id),
      ));
    return result?.ordinal ?? 0;
  }

  async listVersions(tenant_id: string, agent_id: string, page: VersionPage): Promise<Page<AgentVersion, number>> {
    const rows = await this.connections.getConnection().select().from(agent_versions).where(and(
      eq(agent_versions.tenant_id, tenant_id),
      eq(agent_versions.agent_id, agent_id),
      page.after === undefined ? undefined : gt(agent_versions.version, page.after),
    )).orderBy(agent_versions.version).limit(page.limit + 1);
    const items = rows.slice(0, page.limit).map((row) => this.decodeVersion(row));
    return { items, next_cursor: rows.length > page.limit ? items.at(-1)?.version ?? null : null };
  }

  async nextVersionOrdinal(tenant_id: string, agent_id: string) {
    const [result] = await this.connections.getConnection().select({ ordinal: max(agent_versions.version) }).from(agent_versions)
      .where(and(eq(agent_versions.tenant_id, tenant_id), eq(agent_versions.agent_id, agent_id)));
    return (result?.ordinal ?? 0) + 1;
  }

  async createVersion(input: NewAgentVersion) {
    const [version] = await this.connections.getConnection().insert(agent_versions).values(input).returning();
    if (!version) {
      throw new Error('Agent version creation returned no row');
    }
    return { ...version, config: input.config };
  }

  private decodeVersion(row: typeof agent_versions.$inferSelect): AgentVersion {
    return { ...row, config: AgentManifest.decodeStoredConfig(row.config) };
  }
}
