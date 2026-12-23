import { PermanentTaskError, WorkerOutcome } from 'el-capitan-sdk';
import type { HandlerOutcome, TaskClientInterface, WorkerTask } from 'el-capitan-sdk';

import { AppError } from '../../lib/app_error.js';
import { JsonData } from '../../lib/json_data.js';
import { RunDeliveryRejected } from '../../run/run_execution_error.js';
import type { RunExecutionInterface } from '../../run/run_execution_interface.js';
import { run_task_input } from '../../run/run.schemas.js';
import type { ExternalRunAdmission } from '../../run/run_service_interface.js';
import type { TenantIdentityLookup } from '../../tenant/tenant_identity_interface.js';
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
  ) {}

  async handle(task: WorkerTask, execution_signal: AbortSignal): Promise<HandlerOutcome> {
    this.validateAssignment(task);
    const decoded = run_task_input.safeParse(task.input);
    if (!decoded.success) {
      throw new PermanentTaskError('Invalid execute task input');
    }
    execution_signal.throwIfAborted();
    const context = await this.tenants.findActiveTenant(this.tenant_id);
    if (context?.kind !== 'customer') {
      throw new PermanentTaskError('Mapped tenant is unavailable');
    }
    let run_id: string;
    let source: 'api' | 'el_capitan';
    if (decoded.data.kind === 'existing_run') {
      run_id = decoded.data.run_id;
      source = 'api';
    } else {
      const metadata = await this.tasks.get(task.task_id, { signal: execution_signal });
      if (metadata.id !== task.task_id || metadata.definition_version_id !== task.definition_version_id ||
          !ExecuteDefinition.matchesReference(metadata.definition) ||
          metadata.workflow_run_id !== undefined && !ENGINE_ID.test(metadata.workflow_run_id)) {
        throw new PermanentTaskError('Unexpected execute task metadata');
      }
      execution_signal.throwIfAborted();
      const { kind: _kind, ...input } = decoded.data;
      try {
        const run = await this.admission.admitExternalRun(context, input, task.task_id, metadata.workflow_run_id);
        run_id = run.id;
        source = 'el_capitan';
      } catch (error) {
        if (error instanceof AppError && PERMANENT_ADMISSION_ERRORS.has(error.code)) {
          throw new PermanentTaskError('Execute task could not be admitted');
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
        throw new PermanentTaskError('Execute task is ineligible or permanently failed');
      }
      throw error;
    }
  }

  private validateAssignment(task: WorkerTask): void {
    if (!ENGINE_ID.test(task.task_id) || !ENGINE_ID.test(task.attempt_id) ||
        task.definition_version_id !== this.definition_version_id || !ExecuteDefinition.matchesReference(task.definition) ||
        typeof task.fencing_token !== 'bigint' || task.fencing_token < 1n || task.fencing_token > 9_223_372_036_854_775_807n ||
        !JsonData.isBounded(task.input, 64 * 1024, 64)) {
      throw new PermanentTaskError('Invalid execute assignment');
    }
  }
}
