import type { Page, PageQuery } from '../lib/pagination.js';
import type { TenantContext, TenantIdentity } from '../tenant/tenant.types.js';
import type {
  AgentConfig, AgentCreate, AgentDetail, AgentRecord, AgentSelector, AgentUpdate, AgentVersion, PinnedGraph, VersionPage,
} from './agent.types.js';

export interface AgentServiceInterface {
  createAgent(context: TenantContext, input: AgentCreate): Promise<AgentDetail>;
  publishVersion(context: TenantContext, agent_id: string, config: AgentConfig): Promise<AgentVersion>;
  getAgent(context: TenantContext, id: string): Promise<AgentDetail>;
  listAgents(context: TenantContext, page: PageQuery): Promise<Page<AgentRecord>>;
  updateAgent(context: TenantContext, id: string, patch: AgentUpdate): Promise<AgentRecord>;
  listVersions(context: TenantContext, id: string, page: VersionPage): Promise<Page<AgentVersion, number>>;
  getVersion(context: TenantContext, id: string, ordinal: number): Promise<AgentVersion>;
  listGlobalAgents(page: PageQuery): Promise<Page<AgentRecord>>;
  getGlobalAgent(id: string): Promise<AgentDetail>;
  upgradeAgent(context: TenantContext, id: string, source_version: number): Promise<AgentVersion>;
  resolveAgentGraph(context: TenantContext, selector: unknown): Promise<PinnedGraph>;
}

export interface AgentGraphPinning {
  /** Caller owns an active transaction and has acquired its tenant lock. */
  pinAgentGraph(context: TenantIdentity, selector: AgentSelector): Promise<PinnedGraph>;
}
