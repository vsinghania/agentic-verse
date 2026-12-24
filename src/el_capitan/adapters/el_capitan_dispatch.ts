import { APIError } from 'el-capitan-sdk';
import type { TaskClientInterface, TaskExecution } from 'el-capitan-sdk';

import type { SubmissionPolicy } from '../../run/run.types.js';
import type { DispatchOutcome } from '../../run/run_dispatch_interface.js';
import type { TaskGateway, TaskObservation, TaskSubmission } from '../../coordinator/task_gateway_interface.js';
import { ExecuteDefinition } from './execute_definition.js';

export class ElCapitanDispatch implements TaskGateway {
  constructor(private readonly tasks: TaskClientInterface, private readonly definition_version_id: string) {}

  async submitRun(
    run_id: string,
    signal: AbortSignal,
    policy: SubmissionPolicy = ExecuteDefinition.policy,
  ): Promise<TaskSubmission> {
    try {
      const { task } = await this.tasks.submit({
        definition: ExecuteDefinition.reference,
        input: { kind: 'existing_run', run_id },
        idempotency_key: run_id,
        execution_policy: policy,
      }, { signal });
      this.verifyTask(task, task.id);
      if (task.workflow_run_id !== undefined) {
        throw new Error('Expected a standalone El Capitan task');
      }
      return { outcome: { kind: 'accepted', task_id: task.id } };
    } catch (error) {
      return { outcome: this.classifySubmissionError(error), error };
    }
  }

  async observeTask(task_id: string, signal: AbortSignal): Promise<TaskObservation> {
    const task = await this.tasks.get(task_id, { signal });
    this.verifyTask(task, task_id);
    if (task.status === 'failed' && task.error_code === 'task_timeout') {
      return 'task_timeout';
    }
    if (task.status === 'failed' || task.status === 'skipped' || task.status === 'succeeded') {
      return task.status;
    }
    return 'nonterminal';
  }

  private classifySubmissionError(error: unknown): DispatchOutcome {
    if (!(error instanceof APIError) || error.diagnostics.outcome_unknown) {
      return { kind: 'unconfirmed' };
    }
    if (error.status === 409 && error.code === 'idempotency_conflict') {
      return { kind: 'idempotency_conflict' };
    }
    if ([400, 413, 422].includes(error.status)) {
      return { kind: 'rejected' };
    }
    return { kind: 'unconfirmed' };
  }

  private verifyTask(task: TaskExecution, expected_id: string): void {
    if (task.id !== expected_id || task.definition_version_id !== this.definition_version_id ||
        !ExecuteDefinition.matchesReference(task.definition)) {
      throw new Error('Unexpected El Capitan task identity');
    }
  }
}
