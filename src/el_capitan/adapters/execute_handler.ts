import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';
import { PermanentTaskError, WorkerOutcome } from 'el-capitan-sdk';
import type { HandlerOutcome, TaskClientInterface, WorkerTask } from 'el-capitan-sdk';

import { AppError } from '../../lib/app_error.js';
import { JsonData } from '../../lib/json_data.js';
import { logger } from '../../platform/logging/logger.js';
import { RunDeliveryRejected } from '../../run/run_execution_error.js';
import type { RunExecutionInterface } from '../../run/run_execution_interface.js';
import { run_task_input } from '../../run/run.schemas.js';
import type { ExternalRunAdmission } from '../../run/run_service_interface.js';
import type { TenantIdentityLookup } from '../../tenant/tenant_identity_interface.js';
import type { SessionDefinition } from '../el_capitan.types.js';
import { SessionWait } from './session_wait.js';
import { ExecuteDefinition } from './execute_definition.js';

const ENGINE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PERMANENT_ADMISSION_ERRORS = new Set(['invalid_input', 'forbidden', 'not_found', 'conflict']);

export class ExecuteHandler {
  constructor(
    private readonly tenant_id: string,
    private readonly worker_id: string,
    private readonly definition_version_id: string,
    private readonly tenants: TenantIdentityLookup,
    private readonly tasks: TaskClientInterface,
    private readonly admission: ExternalRunAdmission,
    private readonly execution: RunExecutionInterface,
    private readonly session_definition?: SessionDefinition,
  ) {}

  async handle(task: WorkerTask, execution_signal: AbortSignal): Promise<HandlerOutcome> {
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
          tenant_id: this.tenant_id,
          task_id: ENGINE_ID.test(task.task_id) ? task.task_id : undefined,
          attempt_id: ENGINE_ID.test(task.attempt_id) ? task.attempt_id : undefined,
          outcome: error instanceof PermanentTaskError ? 'permanent_failure' : 'retryable_failure',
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
    const assigned_input = task.input;
    if (!JsonData.isBounded(assigned_input, 64 * 1024, 64)) {
      throw new PermanentTaskError('Invalid execute assignment');
    }
    const decoded = run_task_input.safeParse(task.input);
    if (!decoded.success) {
      throw this.permanentFailure('Invalid execute task input', decoded.error);
    }
    execution_signal.throwIfAborted();
    const context = await this.tenants.findActiveTenant(this.tenant_id);
    if (context?.kind !== 'customer') {
      throw new PermanentTaskError('Mapped tenant is unavailable');
    }
    let run_id: string;
    let source: 'api' | 'el_capitan';
    if (decoded.data.kind === 'session' && task.definition.version !== 2n ||
        decoded.data.kind === 'existing_run' && task.definition.version !== 1n ||
        decoded.data.kind !== 'session' && (task.pending_resume || task.checkpoint_state !== undefined)) {
      throw new PermanentTaskError('Execute input does not match the assigned definition');
    }
    if (decoded.data.kind === 'existing_run') {
      run_id = decoded.data.run_id;
      source = 'api';
    } else {
      const metadata = await this.tasks.get(task.task_id, { signal: execution_signal });
      if (metadata.id !== task.task_id || metadata.definition_version_id !== task.definition_version_id ||
          !ExecuteDefinition.matchesReference(metadata.definition, task.definition.version === 2n ? 2n : 1n) ||
          metadata.status !== 'running' || metadata.input === undefined ||
          !JsonData.isBounded(metadata.input, 64 * 1024, 64) ||
          JsonData.canonical(metadata.input) !== JsonData.canonical(assigned_input) ||
          metadata.workflow_run_id !== undefined && !ENGINE_ID.test(metadata.workflow_run_id)) {
        throw new PermanentTaskError('Unexpected execute task metadata');
      }
      execution_signal.throwIfAborted();
      const { kind: _kind, ...input } = decoded.data;
      try {
        const resumed_run_id = 'session_id' in input ? SessionWait.resumedRun(task, input.session_id) : undefined;
        const { run, waiting } = await this.admission.admitExternalRun(
          context,
          input,
          task.task_id,
          metadata.workflow_run_id,
          resumed_run_id,
        );
        run_id = run.id;
        if ('session_id' in input) {
          if (waiting) {
            return SessionWait.suspend(task, input.session_id, run_id, this.session_definition?.suspension_timeout_ms);
          }
          await SessionWait.acknowledge(task, input.session_id, run_id, execution_signal);
        }
        source = 'el_capitan';
      } catch (error) {
        if (error instanceof AppError && PERMANENT_ADMISSION_ERRORS.has(error.code)) {
          throw this.permanentFailure('Execute task could not be admitted', error);
        }
        throw error;
      }
    }
    try {
      const outcome = await this.execution.executeRun(context, run_id, source, {
        task_id: task.task_id,
        attempt_id: task.attempt_id,
        fencing_token: task.fencing_token,
        worker_id: this.worker_id,
      }, execution_signal);
      return WorkerOutcome.success(outcome);
    } catch (error) {
      if (error instanceof RunDeliveryRejected || error instanceof AppError && error.code === 'conflict') {
        throw this.permanentFailure('Execute task is ineligible or permanently failed', error);
      }
      throw error;
    }
  }

  private permanentFailure(message: string, cause: unknown): PermanentTaskError {
    const error = new PermanentTaskError(message);
    error.cause = cause;
    return error;
  }

  private validateAssignment(task: WorkerTask): void {
    const v1 = task.definition_version_id === this.definition_version_id && ExecuteDefinition.matchesReference(task.definition);
    const v2 = task.definition_version_id === this.session_definition?.definition_version_id &&
      ExecuteDefinition.matchesReference(task.definition, 2n);
    if (!ENGINE_ID.test(task.task_id) || !ENGINE_ID.test(task.attempt_id) ||
        !v1 && !v2 ||
        typeof task.fencing_token !== 'bigint' || task.fencing_token < 1n || task.fencing_token > 9_223_372_036_854_775_807n) {
      throw new PermanentTaskError('Invalid execute assignment');
    }
  }
}
