import { ServiceError } from '../lib/service_error.js';
import type { AgentRecord, AgentVersion } from './repositories/agent.schema.js';
import type { AgentRepository } from './repositories/agent_repository.js';
import { agent_config } from './types/agent.types.js';

export class AgentVersionSelection {
  private readonly current_versions = new Map<string, Promise<AgentVersion>>();
  private platform_id: Promise<string | undefined> | undefined;

  constructor(private readonly repository: AgentRepository) {}

  async findPlatformTenant(): Promise<string | undefined> {
    this.platform_id ??= this.repository.findPlatformTenant();
    return this.platform_id;
  }

  async requirePlatformTenant(): Promise<string> {
    const tenant_id = await this.findPlatformTenant();
    if (!tenant_id) {
      throw new ServiceError('not_found');
    }
    return tenant_id;
  }

  async requireActiveAgent(tenant_id: string, agent_id: string): Promise<AgentRecord> {
    const agent = await this.repository.findAgent(tenant_id, agent_id);
    if (!agent || agent.status !== 'active') {
      throw new ServiceError('not_found');
    }
    return agent;
  }

  async selectVersion(tenant_id: string, agent_id: string, ordinal?: number): Promise<AgentVersion> {
    const key = `${tenant_id}/${agent_id}/${ordinal ?? 'default'}`;
    const cached = this.current_versions.get(key);
    if (cached) {
      return cached;
    }

    const selected = this.readVersion(tenant_id, agent_id, ordinal);
    this.current_versions.set(key, selected);
    return selected;
  }

  private async readVersion(tenant_id: string, agent_id: string, ordinal?: number): Promise<AgentVersion> {
    const agent = await this.requireActiveAgent(tenant_id, agent_id);
    const version = ordinal === undefined
      ? await this.repository.findVersionById(tenant_id, agent_id, agent.default_version_id)
      : await this.repository.findVersion(tenant_id, agent_id, ordinal);
    if (!version) {
      throw new ServiceError('not_found');
    }

    const parsed = agent_config.safeParse(version.config);
    if (!parsed.success) {
      throw new Error('Invalid stored agent configuration', { cause: parsed.error });
    }
    return { ...version, config: parsed.data };
  }
}
