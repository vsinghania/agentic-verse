import { randomUUID } from 'node:crypto';

import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { ServiceError } from '../lib/service_error.js';
import type { TenantContext } from '../tenant/types/tenant.types.js';
import { AgentGraph } from './agent_graph.js';
import { AgentVersionSelection } from './agent_version_selection.js';
import { GlobalAgentImport } from './global_agent_import.js';
import type { AgentRepository } from './repositories/agent_repository.js';
import { agent_selector } from './types/agent.types.js';
import type { AgentConfig, AgentCreate, AgentPatch, AgentSelector, VersionPage } from './types/agent.types.js';

export class AgentService {
  constructor(private readonly repository: AgentRepository) {}

  async createAgent(context: TenantContext, input: AgentCreate) {
    return this.repository.transaction(context.tenant_id, async (repository) => {
      const version_id = randomUUID();
      const agent = await repository.createAgent({
        id: randomUUID(),
        tenant_id: context.tenant_id,
        name: input.name,
        description: input.description,
        default_version_id: version_id,
      });
      const version = await repository.createVersion({
        id: version_id,
        tenant_id: context.tenant_id,
        agent_id: agent.id,
        version: 1,
        config: input.config,
      });
      await this.validatePublication(repository, context, agent.id);
      return { ...agent, default_version: version };
    });
  }

  async publishVersion(context: TenantContext, agent_id: string, config: AgentConfig) {
    return this.repository.transaction(context.tenant_id, async (repository) => {
      const selection = new AgentVersionSelection(repository);
      await selection.requireActiveAgent(context.tenant_id, agent_id);
      const version = await repository.createVersion({
        id: randomUUID(),
        tenant_id: context.tenant_id,
        agent_id,
        version: await repository.nextVersionOrdinal(context.tenant_id, agent_id),
        config,
      });
      await repository.setDefaultVersion(context.tenant_id, agent_id, version.id);
      await this.validatePublication(repository, context, agent_id);
      return version;
    });
  }

  async getAgent(context: TenantContext, id: string) {
    const agent = await this.repository.findAgent(context.tenant_id, id);
    if (!agent) {
      throw new ServiceError('not_found');
    }
    const default_version = await this.repository.findVersionById(context.tenant_id, id, agent.default_version_id);
    return { ...agent, default_version };
  }

  async listAgents(context: TenantContext, page: PageQuery) {
    return Pagination.fromRows(await this.repository.listAgents(context.tenant_id, page), page.limit);
  }

  async updateAgent(context: TenantContext, id: string, patch: AgentPatch | { status: 'disabled' }) {
    return this.repository.transaction(context.tenant_id, async (repository) => {
      const updated = await repository.updateAgent(context.tenant_id, id, patch);
      if (!updated) {
        throw new ServiceError('not_found');
      }
      return updated;
    });
  }

  async listVersions(context: TenantContext, id: string, page: VersionPage) {
    if (!await this.repository.findAgent(context.tenant_id, id)) {
      throw new ServiceError('not_found');
    }
    const rows = await this.repository.listVersions(context.tenant_id, id, page);
    const items = rows.slice(0, page.limit);
    return { items, next_cursor: rows.length > page.limit ? items.at(-1)?.version ?? null : null };
  }

  async getVersion(context: TenantContext, id: string, ordinal: number) {
    const version = await this.repository.findVersion(context.tenant_id, id, ordinal);
    if (!version) {
      throw new ServiceError('not_found');
    }
    return version;
  }

  async listGlobalAgents(page: PageQuery) {
    const platform_id = await this.repository.findPlatformTenant();
    const rows = platform_id ? await this.repository.listAgents(platform_id, page, true) : [];
    return Pagination.fromRows(rows, page.limit);
  }

  async getGlobalAgent(id: string) {
    const selection = new AgentVersionSelection(this.repository);
    const platform_id = await selection.requirePlatformTenant();
    const agent = await selection.requireActiveAgent(platform_id, id);
    const default_version = await this.repository.findVersionById(platform_id, id, agent.default_version_id);
    return { ...agent, default_version };
  }

  async upgradeAgent(context: TenantContext, id: string, source_version: number) {
    if (context.kind !== 'customer') {
      throw new ServiceError('forbidden');
    }
    return this.repository.transaction(context.tenant_id, async (repository) => {
      const selection = new AgentVersionSelection(repository);
      const agent = await selection.requireActiveAgent(context.tenant_id, id);
      const imports = new GlobalAgentImport(repository, selection, context.tenant_id);
      const local = await imports.upgradeAgent(agent, source_version);
      await this.buildPinnedGraph(repository, context, { kind: 'registered', scope: 'local', id, version: local.version });
      return local;
    });
  }

  resolveAgentGraph(context: TenantContext, selector: AgentSelector) {
    const parsed = agent_selector.safeParse(selector);
    if (!parsed.success) {
      throw new ServiceError('invalid_input');
    }
    return this.repository.transaction(context.tenant_id, (repository) =>
      this.buildPinnedGraph(repository, context, parsed.data),
    );
  }

  private async validatePublication(repository: AgentRepository, context: TenantContext, id: string): Promise<void> {
    const selection = new AgentVersionSelection(repository);
    const platform_id = context.kind === 'platform' ? context.tenant_id : await selection.findPlatformTenant();
    const imports = new GlobalAgentImport(repository, selection, context.tenant_id);
    const graph = new AgentGraph(repository, context.tenant_id, platform_id, (selector, owner_id) => {
      if (selector.scope === 'global' && owner_id !== platform_id) {
        return imports.previewGlobal(selector);
      }
      return selection.selectVersion(owner_id, selector.id, selector.version);
    });
    await graph.resolve({ kind: 'registered', scope: 'local', id });
  }

  private async buildPinnedGraph(repository: AgentRepository, context: TenantContext, selector: AgentSelector) {
    const selection = new AgentVersionSelection(repository);
    const platform_id = context.kind === 'platform' ? context.tenant_id : await selection.findPlatformTenant();
    const imports = new GlobalAgentImport(repository, selection, context.tenant_id);
    const graph = new AgentGraph(repository, context.tenant_id, platform_id, (selected, owner_id) => {
      if (selected.scope === 'global' && context.kind === 'customer') {
        return imports.resolveGlobal(selected);
      }
      return selection.selectVersion(owner_id, selected.id, selected.version);
    });
    return graph.resolve(selector);
  }
}
