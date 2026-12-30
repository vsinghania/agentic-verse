import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import { PermanentTaskError, WorkerOutcome } from 'el-capitan-sdk';
import type {
  DefinitionReference, HandlerOutcome, TaskClientInterface, TaskExecution, TaskHandler, WorkerTask,
} from 'el-capitan-sdk';

import { AppError } from '../../lib/app_error.js';
import type { JsonValue } from '../../lib/json.types.js';
import { JsonData } from '../../lib/json_data.js';
import { logger } from '../../platform/logging/logger.js';
import { RunDeliveryRejected } from '../../run/run_execution_error.js';
import type { RunExecutorInterface } from '../../run/run_executor_interface.js';
import { run_task_input } from '../../run/run.schemas.js';
import type { RunCreate, RunSource, RunTaskInput } from '../../run/run.types.js';
import type { ExternalRunAdmission } from '../../run/run_service_interface.js';
import type { TenantIdentity } from '../../tenant/tenant.types.js';
import type { ElCapitanMapping } from '../el_capitan.types.js';
import type { ElCapitanMappingLookup } from '../el_capitan_mapping_lookup_interface.js';
import type { MappingSubscription } from '../mapping_subscriptions.js';
import { AgentRunTaskDefinition } from './agent_run_task_definition.js';
import type { AssignedDefinition } from './agent_run_task_definition.js';
import { SessionAdmissionSuspension } from './session_admission_suspension.js';

const ENGINE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_FENCING_TOKEN = 9_223_372_036_854_775_807n;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_INPUT_DEPTH = 64;
const PERMANENT_ADMISSION_ERRORS = new Set([
  'invalid_input', 'forbidden', 'tenant_suspended', 'not_found', 'conflict',
]);

type AgentInput = Extract<RunTaskInput, { kind: 'agent' }>;
type SessionInput = Extract<RunTaskInput, { kind: 'session' }>;

/**
 * Translates one SDK assignment into local run admission and execution, and domain errors into task outcomes.
 * Each instance serves one pinned subscription. The SDK overlaps calls on it, so it holds no state of a single task.
 */
export class AgentRunTaskHandler implements TaskHandler {
  readonly definition: DefinitionReference;
  readonly expected_content_hash: string;

  constructor(
    private readonly mapping: ElCapitanMapping,
    private readonly subscription: MappingSubscription,
    private readonly worker_id: string,
    private readonly mapping_lookup: ElCapitanMappingLookup,
    private readonly task_client: TaskClientInterface,
    private readonly external_run_admission: ExternalRunAdmission,
    private readonly run_executor: RunExecutorInterface,
    /** Aborts assigned work when process shutdown reaches its limit, which is shorter than the SDK's fixed drain. */
    private readonly drain_limit_signal: AbortSignal,
    /** Stops the worker from taking more assignments. It does not cancel assigned work. */
    private readonly retireWorker: () => void,
  ) {
    this.definition = { ...AgentRunTaskDefinition.reference, version: subscription.version };
    this.expected_content_hash = subscription.content_hash;
  }

  async execute(task: WorkerTask, signal: AbortSignal): Promise<HandlerOutcome> {
    const execution_signal = AbortSignal.any([signal, this.drain_limit_signal]);
    const tracer = trace.getTracer('agenticverse.worker');
    return tracer.startActiveSpan('worker.execute', (span) => this.executeInSpan(task, execution_signal, span));
  }

  private async executeInSpan(task: WorkerTask, execution_signal: AbortSignal, span: Span): Promise<HandlerOutcome> {
    try {
      return await this.executeTask(task, execution_signal);
    } catch (error) {
      if (!execution_signal.aborted) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        logger.warn({
          tenant_id: this.mapping.tenant_id,
          task_id: ENGINE_ID.test(task.task_id) ? task.task_id : undefined,
          attempt_id: ENGINE_ID.test(task.attempt_id) ? task.attempt_id : undefined,
          outcome: error instanceof PermanentTaskError ? 'permanent_failure' : 'retryable_failure',
          reason: error instanceof PermanentTaskError && error.cause instanceof AppError ? error.cause.code : undefined,
          err: error,
        }, 'Worker execution failed');
      }
      throw error;
    } finally {
      span.end();
    }
  }

  private async executeTask(task: WorkerTask, execution_signal: AbortSignal): Promise<HandlerOutcome> {
    this.validateAssignment(task);
    const input = this.decodeInput(task);
    const tenant = await this.requireMappedTenant(execution_signal);

    switch (input.kind) {
      case 'existing_run':
        return this.executeRun(tenant, task, input.run_id, 'api', execution_signal);
      case 'agent':
        return this.executeExternalAgent(tenant, task, input, execution_signal);
      case 'session':
        return this.executeSessionTurn(tenant, task, input, execution_signal);
    }
  }

  private async executeExternalAgent(
    tenant: TenantIdentity,
    task: WorkerTask,
    input: AgentInput,
    execution_signal: AbortSignal,
  ): Promise<HandlerOutcome> {
    const metadata = await this.readExternalTaskMetadata(task, execution_signal);
    const { kind: _kind, ...create } = input;
    const { run } = await this.admitExternalRun(tenant, task, create, metadata.workflow_run_id);
    return this.executeRun(tenant, task, run.id, 'el_capitan', execution_signal);
  }

  private async executeSessionTurn(
    tenant: TenantIdentity,
    task: WorkerTask,
    input: SessionInput,
    execution_signal: AbortSignal,
  ): Promise<HandlerOutcome> {
    const metadata = await this.readExternalTaskMetadata(task, execution_signal);
    const { kind: _kind, ...create } = input;
    const resumed_run_id = SessionAdmissionSuspension.readResumedRunId(task, input.session_id);
    const { run, waiting } = await this.admitExternalRun(
      tenant,
      task,
      create,
      metadata.workflow_run_id,
      resumed_run_id,
    );
    if (waiting) {
      return SessionAdmissionSuspension.suspend(
        task,
        input.session_id,
        run.id,
        this.mapping.session_definition?.suspension_timeout_ms,
      );
    }

    await SessionAdmissionSuspension.acknowledgeResume(task, input.session_id, run.id, execution_signal);
    return this.executeRun(tenant, task, run.id, 'el_capitan', execution_signal);
  }

  private async executeRun(
    tenant: TenantIdentity,
    task: WorkerTask,
    run_id: string,
    source: RunSource,
    execution_signal: AbortSignal,
  ): Promise<HandlerOutcome> {
    const attempt_identity = {
      el_capitan_task_id: task.task_id,
      el_capitan_attempt_id: task.attempt_id,
      fencing_token: task.fencing_token,
      worker_id: this.worker_id,
    };
    try {
      const outcome = await this.run_executor.executeRun(tenant, run_id, source, attempt_identity, execution_signal);
      return WorkerOutcome.success(outcome);
    } catch (error) {
      if (error instanceof RunDeliveryRejected || error instanceof AppError && error.code === 'conflict') {
        throw this.permanentFailure('Execute task is ineligible or permanently failed', error);
      }
      throw error;
    }
  }

  private validateAssignment(task: WorkerTask): void {
    const has_safe_ids = ENGINE_ID.test(task.task_id) && ENGINE_ID.test(task.attempt_id);
    const has_valid_fence = typeof task.fencing_token === 'bigint' &&
      task.fencing_token >= 1n && task.fencing_token <= MAX_FENCING_TOKEN;
    if (!has_safe_ids || !this.isPinnedDefinition(task) || !has_valid_fence) {
      throw new PermanentTaskError('Invalid execute assignment');
    }
  }

  private isPinnedDefinition(assigned: AssignedDefinition): boolean {
    const { definition_version_id, version } = this.subscription;
    return AgentRunTaskDefinition.matchesVersion(assigned, definition_version_id, version);
  }

  private decodeInput(task: WorkerTask): RunTaskInput {
    if (!this.isBoundedInput(task.input)) {
      throw new PermanentTaskError('Invalid execute assignment');
    }
    const decoded = run_task_input.safeParse(task.input);
    if (!decoded.success) {
      throw this.permanentFailure('Invalid execute task input', decoded.error);
    }
    if (!this.isCompatibleInput(task, decoded.data)) {
      throw new PermanentTaskError('Execute input does not match the assigned definition');
    }
    return decoded.data;
  }

  // The v2 schema also accepts existing_run, but API dispatch only ever submits it under v1.
  private isCompatibleInput(task: WorkerTask, input: RunTaskInput): boolean {
    if (input.kind === 'session') {
      return task.definition.version === 2n;
    }
    if (task.pending_resume || task.checkpoint_state !== undefined) {
      return false;
    }
    return input.kind === 'agent' || task.definition.version === 1n;
  }

  /**
   * Reads current authority before admission. The engine has already started this attempt and counts every returned
   * assignment as a failed one. A mapping that was changed or disabled therefore only stops further intake, and this
   * assignment still runs. So does one of a suspended tenant, if its run was accepted before. Admission refuses the rest.
   */
  private async requireMappedTenant(execution_signal: AbortSignal): Promise<TenantIdentity> {
    execution_signal.throwIfAborted();
    const authority = await this.mapping_lookup.findAuthority(this.mapping.id);
    const tenant = authority?.tenant;
    if (!tenant || !authority.mapping_active || authority.revision !== this.mapping.revision) {
      this.retireWorker();
    }
    if (!tenant) {
      throw new PermanentTaskError('Mapped tenant is unavailable');
    }
    return tenant;
  }

  /** Confirms with the engine, under the mapped tenant's credentials, that this is the task it assigned. */
  private async readExternalTaskMetadata(task: WorkerTask, execution_signal: AbortSignal): Promise<TaskExecution> {
    const metadata = await this.task_client.get(task.task_id, { signal: execution_signal });
    const is_assigned_task = metadata.id === task.task_id && metadata.status === 'running' &&
      this.isPinnedDefinition(metadata);
    const has_assigned_input = this.isBoundedInput(task.input) && this.isBoundedInput(metadata.input) &&
      JsonData.canonical(metadata.input) === JsonData.canonical(task.input);
    const has_safe_origin = metadata.workflow_run_id === undefined || ENGINE_ID.test(metadata.workflow_run_id);
    if (!is_assigned_task || !has_assigned_input || !has_safe_origin) {
      throw new PermanentTaskError('Unexpected execute task metadata');
    }
    execution_signal.throwIfAborted();
    return metadata;
  }

  private async admitExternalRun(
    tenant: TenantIdentity,
    task: WorkerTask,
    input: RunCreate,
    workflow_run_id: string | undefined,
    resumed_run_id?: string,
  ) {
    try {
      return await this.external_run_admission.admitExternalRun(
        tenant,
        input,
        task.task_id,
        workflow_run_id,
        resumed_run_id,
      );
    } catch (error) {
      if (error instanceof AppError && PERMANENT_ADMISSION_ERRORS.has(error.code)) {
        throw this.permanentFailure('Execute task could not be admitted', error);
      }
      throw error;
    }
  }

  private isBoundedInput(input: unknown): input is JsonValue {
    return JsonData.isBounded(input, MAX_INPUT_BYTES, MAX_INPUT_DEPTH);
  }

  private permanentFailure(message: string, cause: unknown): PermanentTaskError {
    const error = new PermanentTaskError(message);
    error.cause = cause;
    return error;
  }
}
