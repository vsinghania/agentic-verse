export const MAX_GRAPH_NODES = 64;
export const MAX_GRAPH_EDGES = 192;
export const MAX_GRAPH_DEPTH = 16;
export const MAX_PINNED_BYTES = 512 * 1024;

export type AgentRuntime =
  | { kind: 'openai_agents'; model: string; temperature?: number | undefined }
  | { kind: 'codex'; model: string; reasoning_effort?: 'low' | 'medium' | 'high' | undefined };

export interface ToolPermission {
  tool_id: string;
  permission: 'allow';
}

export interface AgentLimits {
  max_turns?: number | undefined;
  timeout_ms?: number | undefined;
}

export interface RegisteredSelector {
  kind: 'registered';
  scope: 'local' | 'global';
  id: string;
  version?: number | undefined;
}

export type AgentSelector = RegisteredSelector | { kind: 'inline'; config: AgentConfig };
export type EdgeKind = 'handoff' | 'delegation';

export interface AgentEdge {
  placement: string;
  kind: EdgeKind;
  agent: AgentSelector;
}

export interface AgentConfig {
  runtime: AgentRuntime;
  instructions: string;
  tools: ToolPermission[];
  instruction_policy_ids: string[];
  edges: AgentEdge[];
  limits: AgentLimits;
}

export interface AgentCreate {
  name: string;
  description: string | null;
  config: AgentConfig;
}

export interface AgentPatch {
  name?: string | undefined;
  description?: string | null | undefined;
}

export type AgentUpdate = AgentPatch | { status: 'disabled' };

export interface VersionPage {
  after?: number | undefined;
  limit: number;
}

export interface AgentRecord {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  status: 'active' | 'disabled';
  default_version_id: string;
  source_agent_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface AgentVersion {
  id: string;
  tenant_id: string;
  agent_id: string;
  version: number;
  config: AgentConfig;
  source_agent_version_id: string | null;
  created_at: Date;
}

export interface AgentDetail extends AgentRecord {
  default_version: AgentVersion | undefined;
}

export interface PinnedNode extends Omit<AgentConfig, 'edges' | 'instruction_policy_ids'> {
  node_id: string;
  agent_id: string | null;
  agent_version_id: string | null;
  version: number | null;
  instruction_policies: { id: string; instructions: string }[];
}

export interface PinnedGraph {
  entry_node_id: string;
  nodes: PinnedNode[];
  edges: { from_node_id: string; to_node_id: string; kind: EdgeKind; placement: string }[];
}
