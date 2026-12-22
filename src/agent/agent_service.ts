import { Id } from '../lib/id.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { ForbiddenError, NotFoundError, ValidationError } from '../lib/app_error.js';
import type { TenantContext } from '../tenant/tenant.types.js';
import { AgentGraph } from './agent_graph.js';
import { AgentVersionSelection } from './agent_version_selection.js';
import { GlobalAgentImport } from './global_agent_import.js';
import type { AgentRepository, LockedAgentRepositories } from './repositories/agent_repository.js';
import { agent_selector } from './agent.types.js';
import type { AgentConfig, AgentCreate, AgentPatch, AgentSelector, VersionPage } from './agent.types.js';

export class AgentService {
  constructor(private readonly repository: AgentRepository) {}

  async createAgent(context: TenantContext, input: AgentCreate) {
    return this.repository.withTenantLock(context.tenant_id, async (repositories) => {
      const { agents: repository } = repositories;
      const version_id = Id.generate();
      const agent = await repository.createAgent({
        id: Id.generate(),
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
      await this.resolveGraph(repositories, context, { kind: 'registered', scope: 'local', id: agent.id }, 'preview');
      return { ...agent, default_version: version };
    });
  }

  async publishVersion(context: TenantContext, agent_id: string, config: AgentConfig) {
    return this.repository.withTenantLock(context.tenant_id, async (repositories) => {
      const { agents: repository } = repositories;
      const selection = new AgentVersionSelection(repository);
      await selection.requireActiveAgent(context.tenant_id, agent_id);
      const version = await repository.createVersion({
        id: Id.generate(),
        tenant_id: context.tenant_id,
        agent_id,
        version: await repository.nextVersionOrdinal(context.tenant_id, agent_id),
        config,
      });
      await repository.setDefaultVersion(context.tenant_id, agent_id, version.id);
      await this.resolveGraph(repositories, context, { kind: 'registered', scope: 'local', id: agent_id }, 'preview');
      return version;
    });
  }

  async getAgent(context: TenantContext, id: string) {
    const agent = await this.repository.findAgent(context.tenant_id, id);
    if (!agent) {
      throw new NotFoundError();
    }
    const default_version = await this.repository.findVersionById(context.tenant_id, id, agent.default_version_id);
    return { ...agent, default_version };
  }

  async listAgents(context: TenantContext, page: PageQuery) {
    return Pagination.fromRows(await this.repository.listAgents(context.tenant_id, page), page.limit);
  }

  async updateAgent(context: TenantContext, id: string, patch: AgentPatch | { status: 'disabled' }) {
    return this.repository.withTenantLock(context.tenant_id, async (repositories) => {
      const { agents: repository } = repositories;
      const updated = await repository.updateAgent(context.tenant_id, id, patch);
      if (!updated) {
        throw new NotFoundError();
      }
      return updated;
    });
  }

  async listVersions(context: TenantContext, id: string, page: VersionPage) {
    if (!await this.repository.findAgent(context.tenant_id, id)) {
      throw new NotFoundError();
    }
    const rows = await this.repository.listVersions(context.tenant_id, id, page);
    const items = rows.slice(0, page.limit);
    return { items, next_cursor: rows.length > page.limit ? items.at(-1)?.version ?? null : null };
  }

  async getVersion(context: TenantContext, id: string, ordinal: number) {
    const version = await this.repository.findVersion(context.tenant_id, id, ordinal);
    if (!version) {
      throw new NotFoundError();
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
      throw new ForbiddenError();
    }
    return this.repository.withTenantLock(context.tenant_id, async (repositories) => {
      const { agents: repository } = repositories;
      const selection = new AgentVersionSelection(repository);
      const agent = await selection.requireActiveAgent(context.tenant_id, id);
      const imports = new GlobalAgentImport(repository, selection, context.tenant_id);
      const local = await imports.upgradeAgent(agent, source_version);
      await this.resolveGraph(
        repositories, context, { kind: 'registered', scope: 'local', id, version: local.version }, 'pin',
      );
      return local;
    });
  }

  resolveAgentGraph(context: TenantContext, selector: AgentSelector) {
    const parsed = agent_selector.safeParse(selector);
    if (!parsed.success) {
      throw new ValidationError();
    }
    return this.repository.withTenantLock(context.tenant_id, (repositories) =>
      this.resolveGraph(repositories, context, parsed.data, 'pin'),
    );
  }

  private async resolveGraph(
    repositories: LockedAgentRepositories,
    context: TenantContext,
    selector: AgentSelector,
    mode: 'preview' | 'pin',
  ) {
    const selection = new AgentVersionSelection(repositories.agents);
    const platform_id = context.kind === 'platform' ? context.tenant_id : await selection.findPlatformTenant();
    const imports = new GlobalAgentImport(repositories.agents, selection, context.tenant_id);
    const select_global = mode === 'preview' ? imports.previewGlobal.bind(imports) : imports.resolveGlobal.bind(imports);
    const graph = new AgentGraph(repositories, context.tenant_id, platform_id, (selected, owner_id) => {
      if (selected.scope === 'global' && owner_id !== platform_id) {
        return select_global(selected);
      }
      return selection.selectVersion(owner_id, selected.id, selected.version);
    });
    return graph.resolve(selector);
  }
}
