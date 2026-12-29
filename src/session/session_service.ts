import type { AgentGraphPinning } from '../agent/agent_service_interface.js';
import { ForbiddenError, NotFoundError } from '../lib/app_error.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import { Id } from '../lib/id.js';
import { Pagination, type PageQuery } from '../lib/pagination.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { SubjectServiceInterface } from '../subject/subject_service_interface.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { TenantLockInterface } from '../tenant/tenant_lock_interface.js';
import type { SessionRepositoryInterface } from './repositories/session_repository_interface.js';
import type { LockedSession, SessionCreate, SessionIdentity } from './session.types.js';
import type { SessionAdmission, SessionServiceInterface } from './session_service_interface.js';

export class SessionService implements SessionServiceInterface, SessionAdmission {
  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly tenant_lock: TenantLockInterface,
    private readonly subjects: SubjectServiceInterface,
    private readonly graphs: AgentGraphPinning,
    private readonly sessions: SessionRepositoryInterface,
  ) {}

  @Transactional((service: SessionService) => service.transactions)
  async createSession(context: TenantIdentity, input: SessionCreate) {
    if (context.kind !== 'customer') {
      throw new ForbiddenError('Sessions require a customer tenant');
    }
    await this.tenant_lock.acquireActive(context.tenant_id);
    const subject = input.subject_external_ref === undefined
      ? undefined
      : await this.subjects.resolveSubject(context, input.subject_external_ref);
    const graph = await this.graphs.pinAgentGraph(context, input.agent);
    return this.sessions.create({
      tenant_id: context.tenant_id,
      id: Id.generate(),
      graph,
      subject_id: subject?.id ?? null,
      continuation_policy: input.continuation_policy,
    });
  }

  async getSession(context: TenantIdentity, id: string) {
    const session = await this.sessions.find({ tenant_id: context.tenant_id, id });
    if (!session) {
      throw new NotFoundError();
    }
    return session;
  }

  async listSessions(context: TenantIdentity, page: PageQuery) {
    return Pagination.fromRows(await this.sessions.list(context.tenant_id, page), page.limit);
  }

  @Transactional((service: SessionService) => service.transactions)
  async resumeSession(context: TenantIdentity, id: string) {
    await this.tenant_lock.acquireActive(context.tenant_id);
    const session = await this.lockSession({ tenant_id: context.tenant_id, id });
    if (session.status === 'PAUSED') {
      await this.sessions.reopen(session);
    }
    return this.getSession(context, id);
  }

  async lockSession(identity: SessionIdentity) {
    const session = await this.sessions.lock(identity);
    if (!session) {
      throw new NotFoundError();
    }
    return session;
  }

  async allocateSequence(session: LockedSession) {
    await this.sessions.advanceSequence(session);
    return session.next_run_sequence;
  }

  async activateRun(session: LockedSession, run_id: string) {
    const entry_node_id = session.continuation_policy === 'last_active'
      ? session.last_active_node_id ?? session.entry_node_id
      : session.entry_node_id;
    const graph = await this.sessions.activate(session, run_id);
    if (graph.entry_node_id !== session.entry_node_id || !graph.nodes.some((node) => node.node_id === entry_node_id)) {
      throw new Error('Invalid session continuation node');
    }
    return { graph, entry_node_id };
  }

  async finishRun(identity: SessionIdentity, run_id: string, final_node_id: string | null) {
    await this.sessions.finish(identity, run_id, final_node_id);
  }
}
