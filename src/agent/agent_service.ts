import { Id } from '../lib/id.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import { ForbiddenError, NotFoundError } from '../lib/app_error.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { TenantContext, TenantIdentity } from '../tenant/tenant.types.js';
import type { TenantLockInterface } from '../tenant/tenant_lock_interface.js';
import { AgentGraph } from './agent_graph.js';
import { AgentVersionSelection } from './agent_version_selection.js';
import { GlobalAgentImport } from './global_agent_import.js';
import type { AgentGraphReferences, AgentRepositoryInterface } from './repositories/agent_repository_interface.js';
import { AgentManifest } from './agent.schemas.js';
import type { AgentGraphPinning, AgentServiceInterface } from './agent_service_interface.js';
import type { AgentConfig, AgentCreate, AgentSelector, AgentUpdate, VersionPage } from './agent.types.js';

export class AgentService implements AgentServiceInterface, AgentGraphPinning {
  constructor(
    private readonly repository: AgentRepositoryInterface,
    private readonly references: AgentGraphReferences,
    private readonly tenant_lock: TenantLockInterface,
    private readonly transactions: TransactionManagerInterface,
  ) {}

  @Transactional((service: AgentService) => service.transactions)
  async createAgent(context: TenantContext, input: AgentCreate) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    const version_id = Id.generate();
    const agent = await this.repository.createAgent({
      id: Id.generate(),
      tenant_id: context.tenant_id,
      name: input.name,
      description: input.description,
      default_version_id: version_id,
    });
    const version = await this.repository.createVersion({
      id: version_id,
      tenant_id: context.tenant_id,
      agent_id: agent.id,
      version: 1,
      config: input.config,
    });
    await this.resolveGraph(context, { kind: 'registered', scope: 'local', id: agent.id }, 'preview');
    return { ...agent, default_version: version };
  }

  @Transactional((service: AgentService) => service.transactions)
  async publishVersion(context: TenantContext, agent_id: string, config: AgentConfig) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    const selection = new AgentVersionSelection(this.repository);
    await selection.requireActiveAgent(context.tenant_id, agent_id);
    const version = await this.repository.createVersion({
      id: Id.generate(),
      tenant_id: context.tenant_id,
      agent_id,
      version: await this.repository.nextVersionOrdinal(context.tenant_id, agent_id),
      config,
    });
    await this.repository.setDefaultVersion(context.tenant_id, agent_id, version.id);
    await this.resolveGraph(context, { kind: 'registered', scope: 'local', id: agent_id }, 'preview');
    return version;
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

  @Transactional((service: AgentService) => service.transactions)
  async updateAgent(context: TenantContext, id: string, patch: AgentUpdate) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    const updated = await this.repository.updateAgent(context.tenant_id, id, patch);
    if (!updated) {
      throw new NotFoundError();
    }
    return updated;
  }

  async listVersions(context: TenantContext, id: string, page: VersionPage) {
    if (!await this.repository.findAgent(context.tenant_id, id)) {
      throw new NotFoundError();
    }
    return this.repository.listVersions(context.tenant_id, id, page);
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

  @Transactional((service: AgentService) => service.transactions)
  async upgradeAgent(context: TenantContext, id: string, source_version: number) {
    if (context.kind !== 'customer') {
      throw new ForbiddenError();
    }
    await this.tenant_lock.acquireActive(context.tenant_id);
    const selection = new AgentVersionSelection(this.repository);
    const agent = await selection.requireActiveAgent(context.tenant_id, id);
    const imports = new GlobalAgentImport(this.repository, selection, context.tenant_id);
    const local = await imports.upgradeAgent(agent, source_version);
    await this.resolveGraph(
      context, { kind: 'registered', scope: 'local', id, version: local.version }, 'pin',
    );
    return local;
  }

  resolveAgentGraph(context: TenantContext, input: unknown) {
    return this.pinGraphWithTenantLock(context, AgentManifest.decodeSelector(input));
  }

  @Transactional((service: AgentService) => service.transactions)
  private async pinGraphWithTenantLock(context: TenantIdentity, selector: AgentSelector) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    return this.pinAgentGraph(context, selector);
  }

  pinAgentGraph(context: TenantIdentity, selector: AgentSelector) {
    return this.resolveGraph(context, selector, 'pin');
  }

  private async resolveGraph(
    context: TenantIdentity,
    selector: AgentSelector,
    mode: 'preview' | 'pin',
  ) {
    const selection = new AgentVersionSelection(this.repository);
    const platform_id = context.kind === 'platform' ? context.tenant_id : await selection.findPlatformTenant();
    const imports = new GlobalAgentImport(this.repository, selection, context.tenant_id);
    const select_global = mode === 'preview' ? imports.previewGlobal.bind(imports) : imports.resolveGlobal.bind(imports);
    const graph = new AgentGraph(this.references, context.tenant_id, platform_id, (selected, owner_id) => {
      if (selected.scope === 'global' && owner_id !== platform_id) {
        return select_global(selected);
      }
      return selection.selectVersion(owner_id, selected.id, selected.version);
    });
    return graph.resolve(selector);
  }
}
