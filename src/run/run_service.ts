import { createHash } from 'node:crypto';

import type { AgentGraphPinning } from '../agent/agent_service_interface.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../lib/app_error.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import { Id } from '../lib/id.js';
import type { JsonValue } from '../lib/json.types.js';
import { JsonData } from '../lib/json_data.js';
import { Pagination } from '../lib/pagination.js';
import type { PageQuery } from '../lib/pagination.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { InvocationKind } from '../runtime/invocation.types.js';
import type { SubjectServiceInterface } from '../subject/subject_service_interface.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { TenantLockInterface } from '../tenant/tenant_lock_interface.js';
import type { DispatchRepositoryInterface } from './repositories/dispatch_repository_interface.js';
import type { InvocationRepositoryInterface } from './repositories/invocation_repository_interface.js';
import type { NewRun, RunAttemptRepositoryInterface, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { AttemptPage, RunCreate } from './run.types.js';
import type { ExternalRunAdmission, RunServiceInterface } from './run_service_interface.js';

export class RunService implements RunServiceInterface, ExternalRunAdmission {
  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly tenant_lock: TenantLockInterface,
    private readonly subjects: SubjectServiceInterface,
    private readonly graphs: AgentGraphPinning,
    private readonly runs: RunRepositoryInterface,
    private readonly attempts: RunAttemptRepositoryInterface,
    private readonly invocations: InvocationRepositoryInterface,
    private readonly outbox: DispatchRepositoryInterface,
  ) {}

  @Transactional((service: RunService) => service.transactions)
  async createRun(context: TenantIdentity, input: RunCreate, key: string) {
    this.requireCustomerTenant(context);
    await this.tenant_lock.acquire(context.tenant_id);
    const request_hash = this.hashRequest(input);
    const existing = await this.runs.findRunByKey(context.tenant_id, key);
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
  ) {
    this.requireCustomerTenant(context);
    await this.tenant_lock.acquire(context.tenant_id);
    const existing = await this.runs.findRunByTask(context.tenant_id, task_id);
    if (existing) {
      if (existing.source !== 'el_capitan' || existing.el_capitan_workflow_run_id !== (workflow_run_id ?? null)) {
        throw new ConflictError('Task is already associated with a different run origin');
      }
      return existing;
    }
    return this.persistRun(context, input, {
      source: 'el_capitan',
      el_capitan_task_id: task_id,
      el_capitan_workflow_run_id: workflow_run_id,
    });
  }

  async getRun(context: TenantIdentity, id: string) {
    const run = await this.runs.findRunDetail(context.tenant_id, id);
    if (!run) {
      throw new NotFoundError();
    }
    return run;
  }

  async listRuns(context: TenantIdentity, page: PageQuery) {
    return Pagination.fromRows(await this.runs.listRuns(context.tenant_id, page), page.limit);
  }

  async listInvocations(context: TenantIdentity, id: string, kind: InvocationKind, page: PageQuery) {
    const run = await this.requireRun(context, id);
    const rows = await this.invocations.list(run, kind, page);
    return Pagination.fromRows(rows.map((row) => {
      if (row.kind === 'tool') {
        const { binding_hash: _binding, ...tool } = row;
        return tool;
      }
      return row;
    }), page.limit);
  }

  async readEvents(context: TenantIdentity, id: string, after: bigint) {
    const run = await this.runs.findRun(context.tenant_id, id);
    if (!run) {
      throw new NotFoundError();
    }
    const events = await this.runs.listEvents(context.tenant_id, id, after, 50);
    return { events, terminal: run.status === 'SUCCEEDED' || run.status === 'FAILED' };
  }

  private async requireRun(context: TenantIdentity, id: string) {
    if (!await this.runs.findRun(context.tenant_id, id)) {
      throw new NotFoundError();
    }
    return { tenant_id: context.tenant_id, id };
  }

  async listAttempts(context: TenantIdentity, id: string, page: AttemptPage) {
    await this.requireRun(context, id);
    const rows = await this.attempts.listAttempts(context.tenant_id, id, page);
    const items = rows.slice(0, page.limit);
    return { items, next_cursor: rows.length > page.limit ? items.at(-1)?.attempt_number ?? null : null };
  }

  private requireCustomerTenant(context: TenantIdentity): void {
    if (context.kind !== 'customer') {
      throw new ForbiddenError('Standalone execution requires a customer tenant');
    }
  }

  private async persistRun(
    context: TenantIdentity,
    input: RunCreate,
    origin: Pick<NewRun, 'source' | 'idempotency_key' | 'request_hash' | 'el_capitan_task_id' | 'el_capitan_workflow_run_id'>,
  ) {
    const subject = input.subject_external_ref === undefined
      ? undefined
      : await this.subjects.resolveSubject(context, input.subject_external_ref);
    const graph = await this.graphs.pinAgentGraph(context, input.agent);
    const entry = graph.nodes.find((node) => node.node_id === graph.entry_node_id);
    if (!entry) {
      throw new Error('Missing entry node');
    }
    const identity = { tenant_id: context.tenant_id, id: Id.generate() };
    const run = await this.runs.createRun({
      ...identity,
      ...origin,
      graph,
      subject_id: subject?.id ?? null,
      input: input.input,
    });
    if (origin.source === 'api') {
      const limits = entry.limits;
      if (limits.run_timeout_ms !== undefined) {
        throw new ValidationError('Overall run timeout requires a newer El Capitan SDK');
      }
      await this.outbox.enqueue(context.tenant_id, run.id, {
        max_attempts: limits.max_attempts ?? 3,
        max_suspensions: 0,
        attempt_timeout_ms: limits.attempt_timeout_ms ?? limits.timeout_ms ?? 30_000,
        retry_base_ms: 250,
        retry_cap_ms: 2000,
      });
    }
    await this.runs.appendRunEvent(identity, 'run.queued');
    return run;
  }

  private hashRequest(input: RunCreate): string {
    // Selector defaults have already been applied at ingress. Omit undefined optionals as JSON does.
    const normalized: unknown = JSON.parse(JSON.stringify({
      agent: input.agent,
      subject_external_ref: input.subject_external_ref,
      input: input.input,
    }));
    if (!JsonData.isBounded(normalized, 256 * 1024, 64)) {
      throw new ValidationError();
    }
    const canonical: JsonValue = normalized;
    return createHash('sha256').update(JsonData.canonical(canonical)).digest('hex');
  }
}
