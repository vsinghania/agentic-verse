import type { PinnedGraph } from '../../agent/agent.types.js';
import type { PageQuery } from '../../lib/pagination.js';
import type { LockedSession, NewSession, SessionIdentity, SessionView } from '../session.types.js';

export interface SessionRepositoryInterface {
  create(input: NewSession): Promise<SessionView>;
  find(identity: SessionIdentity): Promise<SessionView | undefined>;
  list(tenant_id: string, page: PageQuery): Promise<SessionView[]>;
  lock(identity: SessionIdentity): Promise<LockedSession | undefined>;
  advanceSequence(session: LockedSession): Promise<void>;
  activate(session: LockedSession, run_id: string): Promise<PinnedGraph>;
  finish(identity: SessionIdentity, run_id: string, final_node_id: string | null): Promise<void>;
  reopen(session: LockedSession): Promise<void>;
}
