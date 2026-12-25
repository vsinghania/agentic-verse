import type { AgentSelector, PinnedGraph } from '../agent/agent.types.js';

export const CONTINUATION_POLICIES = ['entry_agent', 'last_active'] as const;
export type ContinuationPolicy = typeof CONTINUATION_POLICIES[number];

export interface SessionCreate {
  agent: AgentSelector;
  subject_external_ref?: string | undefined;
  continuation_policy: ContinuationPolicy;
}

export interface SessionIdentity {
  tenant_id: string;
  id: string;
}

export interface SessionState {
  id: string;
  subject_id: string | null;
  entry_node_id: string;
  last_active_node_id: string | null;
  continuation_policy: ContinuationPolicy;
  status: 'OPEN' | 'PAUSED';
  active_run_id: string | null;
  paused_by_run_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface SessionView extends SessionState {
  entry_agent_id: string | null;
  entry_agent_version_id: string | null;
  entry_agent_version: number | null;
}

export interface LockedSession extends SessionState, SessionIdentity {
  next_run_sequence: bigint;
}

export interface NewSession extends SessionIdentity {
  graph: PinnedGraph;
  subject_id: string | null;
  continuation_policy: ContinuationPolicy;
}
