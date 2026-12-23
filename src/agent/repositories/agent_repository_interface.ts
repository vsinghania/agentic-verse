import type { InstructionPolicyLookup } from '../../instruction_policy/repositories/instruction_policy_repository_interface.js';
import type { Page, PageQuery } from '../../lib/pagination.js';
import type { ToolLookup } from '../../tool/repositories/tool_repository_interface.js';
import type { AgentRecord, AgentUpdate, AgentVersion, VersionPage } from '../agent.types.js';

export interface NewAgent extends Pick<AgentRecord, 'id' | 'tenant_id' | 'name' | 'description' | 'default_version_id'> {
  source_agent_id?: string;
}

export interface NewAgentVersion extends Pick<AgentVersion, 'id' | 'tenant_id' | 'agent_id' | 'version' | 'config'> {
  source_agent_version_id?: string;
}

export interface AgentGraphReferences {
  tools: ToolLookup;
  policies: InstructionPolicyLookup;
}

export interface LockedAgentRepositories extends AgentGraphReferences {
  agents: AgentRepositoryInterface;
}

export interface AgentRepositoryInterface {
  withTenantLock<Result>(
    tenant_id: string,
    operation: (repositories: LockedAgentRepositories) => Promise<Result>,
  ): Promise<Result>;
  findPlatformTenant(): Promise<string | undefined>;
  findAgent(tenant_id: string, id: string): Promise<AgentRecord | undefined>;
  findImportedAgent(tenant_id: string, source_agent_id: string): Promise<AgentRecord | undefined>;
  listAgents(tenant_id: string, page: PageQuery, active_only?: boolean): Promise<AgentRecord[]>;
  createAgent(input: NewAgent): Promise<AgentRecord>;
  updateAgent(tenant_id: string, id: string, patch: AgentUpdate): Promise<AgentRecord | undefined>;
  setDefaultVersion(tenant_id: string, id: string, version_id: string): Promise<AgentRecord>;
  findVersion(tenant_id: string, agent_id: string, ordinal: number): Promise<AgentVersion | undefined>;
  findVersionById(tenant_id: string, agent_id: string, id: string): Promise<AgentVersion | undefined>;
  findImportedVersion(
    tenant_id: string,
    agent_id: string,
    source_version_id: string,
  ): Promise<Pick<AgentVersion, 'id' | 'version'> | undefined>;
  highestImportedSourceOrdinal(tenant_id: string, agent_id: string, platform_id: string): Promise<number>;
  listVersions(tenant_id: string, agent_id: string, page: VersionPage): Promise<Page<AgentVersion, number>>;
  nextVersionOrdinal(tenant_id: string, agent_id: string): Promise<number>;
  createVersion(input: NewAgentVersion): Promise<AgentVersion>;
}
