import type { PinnedGraph } from '../agent/agent.types.js';
import type { Page, PageQuery } from '../lib/pagination.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { LockedSession, SessionCreate, SessionIdentity, SessionView } from './session.types.js';

export interface SessionServiceInterface {
  createSession(context: TenantIdentity, input: SessionCreate): Promise<SessionView>;
  getSession(context: TenantIdentity, id: string): Promise<SessionView>;
  listSessions(context: TenantIdentity, page: PageQuery): Promise<Page<SessionView>>;
  resumeSession(context: TenantIdentity, id: string): Promise<SessionView>;
}

export interface SessionAdmission {
  getSession(context: TenantIdentity, id: string): Promise<SessionView>;
  /** Requires a transaction. Acquire before any run lock. */
  lockSession(identity: SessionIdentity): Promise<LockedSession>;
  allocateSequence(session: LockedSession): Promise<bigint>;
  activateRun(session: LockedSession, run_id: string): Promise<{ graph: PinnedGraph; entry_node_id: string }>;
  finishRun(identity: SessionIdentity, run_id: string, final_node_id: string | null): Promise<void>;
}
