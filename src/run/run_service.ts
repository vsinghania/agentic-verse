import { createHash } from 'node:crypto';

import type { PinnedGraph } from '../agent/agent.types.js';
import type { AgentGraphPinning } from '../agent/agent_service_interface.js';
import { ConflictError, ForbiddenError, NotFoundError, TenantSuspendedError, ValidationError } from '../lib/app_error.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import { Id } from '../lib/id.js';
import type { JsonValue } from '../lib/json.types.js';
import { JsonData } from '../lib/json_data.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { InvocationKind } from '../runtime/invocation.types.js';
import type { SessionAdmission } from '../session/session_service_interface.js';
import type { SubjectServiceInterface } from '../subject/subject_service_interface.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { TenantLockInterface } from '../tenant/tenant_lock_interface.js';
import type { DispatchRepositoryInterface } from './repositories/dispatch_repository_interface.js';
import type { InvocationRepositoryInterface } from './repositories/invocation_repository_interface.js';
import type { NewRun, RunAttemptRepositoryInterface, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { AttemptPage, RunCreate, RunView, StandaloneRunCreate } from './run.types.js';
import type { ExternalRunAdmission, RunServiceInterface, SessionRunAdmission } from './run_service_interface.js';

type RunOrigin = Pick<
  NewRun,
  'source' | 'idempotency_key' | 'request_hash' | 'el_capitan_task_id' | 'el_capitan_workflow_run_id'
>;
type RunRegistration = RunOrigin & Pick<NewRun, 'tenant_id' | 'id' | 'input'>;

export class RunService implements RunServiceInterface, ExternalRunAdmission, SessionRunAdmission {
  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly tenant_lock: TenantLockInterface,
    private readonly subjects: SubjectServiceInterface,
    private readonly graphs: AgentGraphPinning,
    private readonly run_repository: RunRepositoryInterface,
    private readonly run_attempt_repository: RunAttemptRepositoryInterface,
    private readonly invocation_repository: InvocationRepositoryInterface,
    private readonly dispatch_repository: DispatchRepositoryInterface,
    private readonly session_admission: SessionAdmission,
  ) {}

  @Transactional((service: RunService) => service.transactions)
  async createRun(context: TenantIdentity, input: RunCreate, key: string) {
    this.requireCustomerTenant(context);
    await this.tenant_lock.acquireActive(context.tenant_id);
    const request_hash = this.hashRequest(input);
    const existing = await this.run_repository.findRunByKey(context.tenant_id, key);
    if (existing) {
      if (existing.request_hash !== request_hash) {
        throw new ConflictError('Idempotency-Key has already been used for a different run');
      }
      return { run: existing.run, created: false };
    }
    const run = await this.persistRun(context, input, { source: 'api', idempotency_key: key, request_hash });
    return { run, created: true };
  }

  @Transactional((service: RunService) => service.transactions)
  async admitExternalRun(
    context: TenantIdentity,
    input: RunCreate,
    task_id: string,
    workflow_run_id: string | undefined,
    resumed_run_id?: string,
  ) {
    this.requireCustomerTenant(context);
    const tenant_status = await this.tenant_lock.acquire(context.tenant_id);
    const registered = await this.run_repository.findRunByTask(context.tenant_id, task_id);
    if (resumed_run_id !== undefined && registered?.run.id !== resumed_run_id) {
      throw new ConflictError('Resume does not identify a registered run');
    }
    if (registered) {
      this.requireSameRegistration(registered, input, workflow_run_id);
      if (resumed_run_id !== undefined && registered.run.entry_node_id === null) {
        throw new ConflictError('Session admission has not been reserved');
      }
      return this.admitExternalTurn(context.tenant_id, registered.run);
    }
    // A registered run was accepted earlier and settles. This task would create a new one.
    if (tenant_status !== 'active') {
      throw new TenantSuspendedError();
    }
    const run = await this.persistRun(context, input, {
      source: 'el_capitan',
      el_capitan_task_id: task_id,
      el_capitan_workflow_run_id: workflow_run_id,
    });
    return this.admitExternalTurn(context.tenant_id, run);
  }

  // A redelivered task must describe the run it registered first.
  private requireSameRegistration(
    registered: { run: RunView; input: JsonValue },
    input: RunCreate,
    workflow_run_id: string | undefined,
  ): void {
    const existing = registered.run;
    if (existing.source !== 'el_capitan' || existing.el_capitan_workflow_run_id !== (workflow_run_id ?? null)) {
      throw new ConflictError('Task is already associated with a different run origin');
    }
    if (existing.session_id !== ('session_id' in input ? input.session_id : null)) {
      throw new ConflictError('Task is already associated with a different session');
    }
    if (existing.session_id && JsonData.canonical(registered.input) !== JsonData.canonical(input.input)) {
      throw new ConflictError('Task input differs from the registered turn');
    }
  }

  /** Standalone runs never wait. A queued session turn waits until it holds the session slot. */
  private async admitExternalTurn(tenant_id: string, run: RunView) {
    if (!run.session_id || run.status !== 'QUEUED') {
      return { run, waiting: false };
    }
    const admitted = await this.reserveSessionRun(tenant_id, run.id, run.el_capitan_task_id ?? undefined);
    return { run, waiting: !admitted };
  }

  @Transactional((service: RunService) => service.transactions)
  async reserveSessionRun(tenant_id: string, run_id: string, task_id?: string) {
    const run = await this.run_repository.lockRunState(tenant_id, run_id);
    const session = run?.session;
    if (!run || !session || run.status !== 'QUEUED' || run.el_capitan_terminal_status !== null) {
      return false;
    }
    const is_expected_origin = task_id === undefined
      ? run.source === 'api'
      : run.source === 'el_capitan' && run.el_capitan_task_id === task_id;
    if (!is_expected_origin) {
      return false;
    }
    if (session.active_run_id === run.id) {
      return true;
    }
    const can_take_slot = session.status === 'OPEN' && session.active_run_id === null && run.entry_node_id === null;
    if (!can_take_slot || await this.run_repository.findQueueHead(tenant_id, session.id) !== run.id) {
      return false;
    }

    const { graph, entry_node_id } = await this.session_admission.activateRun(session, run.id);
    await this.run_repository.setEntryNode(run, entry_node_id);
    if (run.source === 'api') {
      await this.enqueueRun(tenant_id, run.id, graph, entry_node_id);
    }
    return true;
  }

  async listSessionRuns(context: TenantIdentity, id: string, page: PageQuery) {
    const session = await this.session_admission.getSession(context, id);
    const rows = await this.run_repository.listSessionRuns(context.tenant_id, session, page);
    const items = rows.slice(0, page.limit);
    return { items, next_cursor: rows.length > page.limit ? items.at(-1)?.session_sequence ?? null : null };
  }

  async getRun(context: TenantIdentity, id: string) {
    const run = await this.run_repository.findRunDetail(context.tenant_id, id);
    if (!run) {
      throw new NotFoundError();
    }
    return run;
  }

  async listRuns(context: TenantIdentity, page: PageQuery) {
    return Pagination.fromRows(await this.run_repository.listRuns(context.tenant_id, page), page.limit);
  }

  async listInvocations(context: TenantIdentity, id: string, kind: InvocationKind, page: PageQuery) {
    const run = await this.requireRun(context, id);
    const rows = await this.invocation_repository.list(run, kind, page);
    return Pagination.fromRows(rows.map((row) => {
      if (row.kind === 'tool') {
        const { binding_hash: _binding, ...tool } = row;
        return tool;
      }
      return row;
    }), page.limit);
  }

  async readEvents(context: TenantIdentity, id: string, after: bigint) {
    const run = await this.run_repository.findRun(context.tenant_id, id);
    if (!run) {
      throw new NotFoundError();
    }
    const events = await this.run_repository.listEvents(context.tenant_id, id, after, 50);
    return { events, terminal: run.status === 'SUCCEEDED' || run.status === 'FAILED' };
  }

  private async requireRun(context: TenantIdentity, id: string) {
    if (!await this.run_repository.findRun(context.tenant_id, id)) {
      throw new NotFoundError();
    }
    return { tenant_id: context.tenant_id, id };
  }

  async listAttempts(context: TenantIdentity, id: string, page: AttemptPage) {
    await this.requireRun(context, id);
    const rows = await this.run_attempt_repository.listAttempts(context.tenant_id, id, page);
    const items = rows.slice(0, page.limit);
    return { items, next_cursor: rows.length > page.limit ? items.at(-1)?.attempt_number ?? null : null };
  }

  private requireCustomerTenant(context: TenantIdentity): void {
    if (context.kind !== 'customer') {
      throw new ForbiddenError('Execution requires a customer tenant');
    }
  }

  private async persistRun(
    context: TenantIdentity,
    input: RunCreate,
    origin: RunOrigin,
  ) {
    const identity = { tenant_id: context.tenant_id, id: Id.generate() };
    const record = { ...identity, ...origin, input: input.input };
    const run = 'session_id' in input
      ? await this.registerSessionTurn(record, input.session_id)
      : await this.createStandaloneRun(context, record, input);
    await this.run_repository.appendRunEvent(identity, 'run.queued');
    return run;
  }

  // The turn takes its FIFO place now. Its graph entry and dispatch wait for the session slot.
  private async registerSessionTurn(record: RunRegistration, session_id: string): Promise<RunView> {
    const session = await this.session_admission.lockSession({ tenant_id: record.tenant_id, id: session_id });
    const session_sequence = await this.session_admission.allocateSequence(session);
    return this.run_repository.createRun({
      ...record,
      session_id: session.id,
      session_sequence,
      subject_id: session.subject_id,
    });
  }

  private async createStandaloneRun(
    context: TenantIdentity,
    record: RunRegistration,
    input: StandaloneRunCreate,
  ): Promise<RunView> {
    const subject = input.subject_external_ref === undefined
      ? undefined
      : await this.subjects.resolveSubject(context, input.subject_external_ref);
    const graph = await this.graphs.pinAgentGraph(context, input.agent);
    const run = await this.run_repository.createRun({ ...record, graph, subject_id: subject?.id ?? null });
    if (record.source === 'api') {
      await this.enqueueRun(context.tenant_id, run.id, graph, graph.entry_node_id);
    }
    return run;
  }

  private async enqueueRun(tenant_id: string, run_id: string, graph: PinnedGraph, entry_node_id: string) {
    const entry = graph.nodes.find((node) => node.node_id === entry_node_id);
    if (!entry) {
      throw new Error('Missing entry node');
    }
    const limits = entry.limits;
    await this.dispatch_repository.enqueue(tenant_id, run_id, {
      max_attempts: limits.max_attempts ?? 3,
      max_suspensions: 0,
      attempt_timeout_ms: limits.attempt_timeout_ms ?? limits.timeout_ms ?? 30_000,
      ...(limits.run_timeout_ms === undefined ? {} : { task_timeout_ms: limits.run_timeout_ms }),
      retry_base_ms: 250,
      retry_cap_ms: 2000,
    });
  }

  private hashRequest(input: RunCreate): string {
    // Selector defaults have already been applied at ingress. Omit undefined optionals as JSON does.
    const normalized: unknown = JSON.parse(JSON.stringify(input));
    if (!JsonData.isBounded(normalized, 256 * 1024, 64)) {
      throw new ValidationError();
    }
    const canonical: JsonValue = normalized;
    return createHash('sha256').update(JsonData.canonical(canonical)).digest('hex');
  }
}
