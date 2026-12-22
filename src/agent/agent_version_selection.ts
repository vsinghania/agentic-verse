import { NotFoundError } from '../lib/app_error.js';
import type { AgentRecord, AgentVersion } from './repositories/agent.schema.js';
import type { AgentRepository } from './repositories/agent_repository.js';
import { agent_config } from './agent.types.js';

// Request-scoped selection keeps repeated references on the same immutable version.
export class AgentVersionSelection {
  private readonly current_versions = new Map<string, AgentVersion>();
  private platform_id: string | null | undefined;

  constructor(private readonly repository: AgentRepository) {}

  async findPlatformTenant(): Promise<string | undefined> {
    if (this.platform_id === undefined) {
      this.platform_id = await this.repository.findPlatformTenant() ?? null;
    }
    return this.platform_id ?? undefined;
  }

  async requirePlatformTenant(): Promise<string> {
    const tenant_id = await this.findPlatformTenant();
    if (!tenant_id) {
      throw new NotFoundError();
    }
    return tenant_id;
  }

  async requireActiveAgent(tenant_id: string, agent_id: string): Promise<AgentRecord> {
    const agent = await this.repository.findAgent(tenant_id, agent_id);
    if (!agent || agent.status !== 'active') {
      throw new NotFoundError();
    }
    return agent;
  }

  async selectVersion(tenant_id: string, agent_id: string, ordinal?: number): Promise<AgentVersion> {
    const key = `${tenant_id}/${agent_id}/${ordinal ?? 'default'}`;
    const cached = this.current_versions.get(key);
    if (cached) {
      return cached;
    }

    const selected = await this.readVersion(tenant_id, agent_id, ordinal);
    this.current_versions.set(key, selected);
    return selected;
  }

  private async readVersion(tenant_id: string, agent_id: string, ordinal?: number): Promise<AgentVersion> {
    const agent = await this.requireActiveAgent(tenant_id, agent_id);
    const version = ordinal === undefined
      ? await this.repository.findVersionById(tenant_id, agent_id, agent.default_version_id)
      : await this.repository.findVersion(tenant_id, agent_id, ordinal);
    if (!version) {
      throw new NotFoundError();
    }

    const parsed = agent_config.safeParse(version.config);
    if (!parsed.success) {
      throw new Error('Invalid stored agent configuration', { cause: parsed.error });
    }
    return { ...version, config: parsed.data };
  }
}
