import { and, eq, gt, max, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { InstructionPolicyRepository } from '../../instruction_policy/repositories/instruction_policy_repository.js';
import type { PageQuery } from '../../lib/pagination.js';
import { tenants } from '../../tenant/repositories/tenant.schema.js';
import { ToolRepository } from '../../tool/repositories/tool_repository.js';
import type { AgentPatch, VersionPage } from '../agent.types.js';
import { agents, agent_versions } from './agent.schema.js';

export interface LockedAgentRepositories {
  agents: AgentRepository;
  tools: ToolRepository;
  policies: InstructionPolicyRepository;
}

export class AgentRepository {
  constructor(private readonly db: NodePgDatabase) {}

  withTenantLock<Result>(tenant_id: string, operation: (repositories: LockedAgentRepositories) => Promise<Result>) {
    return this.db.transaction(async (transaction) => {
      // Import and publication can allocate versions on several agents. A tenant row lock gives all
      // same-tenant operations a common order, including the first import before any copy exists.
      await transaction.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, tenant_id)).for('no key update');
      return operation({
        agents: new AgentRepository(transaction),
        tools: new ToolRepository(transaction),
        policies: new InstructionPolicyRepository(transaction),
      });
    });
  }

  async findPlatformTenant() {
    const [platform] = await this.db.select({ id: tenants.id }).from(tenants)
      .where(and(eq(tenants.kind, 'platform'), eq(tenants.status, 'active')));
    return platform?.id;
  }

  async findAgent(tenant_id: string, id: string) {
    const [agent] = await this.db.select().from(agents).where(and(eq(agents.tenant_id, tenant_id), eq(agents.id, id)));
    return agent;
  }

  async findImportedAgent(tenant_id: string, source_agent_id: string) {
    const [agent] = await this.db.select().from(agents).where(and(
      eq(agents.tenant_id, tenant_id), eq(agents.source_agent_id, source_agent_id),
    ));
    return agent;
  }

  listAgents(tenant_id: string, page: PageQuery, active_only = false) {
    return this.db.select().from(agents).where(and(
      eq(agents.tenant_id, tenant_id),
      active_only ? eq(agents.status, 'active') : undefined,
      page.after ? gt(agents.id, page.after) : undefined,
    )).orderBy(agents.id).limit(page.limit + 1);
  }

  async createAgent(input: typeof agents.$inferInsert) {
    const [agent] = await this.db.insert(agents).values(input).returning();
    if (!agent) {
      throw new Error('Agent creation returned no row');
    }
    return agent;
  }

  async updateAgent(tenant_id: string, id: string, patch: AgentPatch | { status: 'disabled' }) {
    const [agent] = await this.db.update(agents).set({ ...patch, updated_at: sql`now()` })
      .where(and(eq(agents.tenant_id, tenant_id), eq(agents.id, id))).returning();
    return agent;
  }

  async setDefaultVersion(tenant_id: string, id: string, version_id: string) {
    const [agent] = await this.db.update(agents).set({
      default_version_id: version_id,
      updated_at: sql`now()`,
    }).where(and(eq(agents.tenant_id, tenant_id), eq(agents.id, id))).returning();
    if (!agent) {
      throw new Error('Agent default update returned no row');
    }
    return agent;
  }

  async findVersion(tenant_id: string, agent_id: string, ordinal: number) {
    const [version] = await this.db.select().from(agent_versions).where(and(
      eq(agent_versions.tenant_id, tenant_id),
      eq(agent_versions.agent_id, agent_id),
      eq(agent_versions.version, ordinal),
    ));
    return version;
  }

  async findVersionById(tenant_id: string, agent_id: string, id: string) {
    const [version] = await this.db.select().from(agent_versions).where(and(
      eq(agent_versions.tenant_id, tenant_id),
      eq(agent_versions.agent_id, agent_id),
      eq(agent_versions.id, id),
    ));
    return version;
  }

  async findImportedVersion(tenant_id: string, agent_id: string, source_version_id: string) {
    const [version] = await this.db.select().from(agent_versions).where(and(
      eq(agent_versions.tenant_id, tenant_id),
      eq(agent_versions.agent_id, agent_id),
      eq(agent_versions.source_agent_version_id, source_version_id),
    ));
    return version;
  }

  async highestImportedSourceOrdinal(tenant_id: string, agent_id: string, platform_id: string) {
    const source = alias(agent_versions, 'source_versions');
    const [result] = await this.db.select({ ordinal: max(source.version) }).from(agent_versions)
      .innerJoin(source, eq(agent_versions.source_agent_version_id, source.id)).where(and(
        eq(agent_versions.tenant_id, tenant_id),
        eq(agent_versions.agent_id, agent_id),
        eq(source.tenant_id, platform_id),
      ));
    return result?.ordinal ?? 0;
  }

  listVersions(tenant_id: string, agent_id: string, page: VersionPage) {
    return this.db.select().from(agent_versions).where(and(
      eq(agent_versions.tenant_id, tenant_id),
      eq(agent_versions.agent_id, agent_id),
      page.after === undefined ? undefined : gt(agent_versions.version, page.after),
    )).orderBy(agent_versions.version).limit(page.limit + 1);
  }

  async nextVersionOrdinal(tenant_id: string, agent_id: string) {
    const [result] = await this.db.select({ ordinal: max(agent_versions.version) }).from(agent_versions)
      .where(and(eq(agent_versions.tenant_id, tenant_id), eq(agent_versions.agent_id, agent_id)));
    return (result?.ordinal ?? 0) + 1;
  }

  async createVersion(input: typeof agent_versions.$inferInsert) {
    const [version] = await this.db.insert(agent_versions).values(input).returning();
    if (!version) {
      throw new Error('Agent version creation returned no row');
    }
    return version;
  }
}
