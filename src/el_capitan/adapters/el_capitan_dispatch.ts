import { APIError } from 'el-capitan-sdk';
import type { TaskClientInterface, TaskExecution } from 'el-capitan-sdk';

import type { DispatchOutcome } from '../../run/run_dispatch_interface.js';
import type { TaskGateway, TaskObservation } from '../../coordinator/task_gateway_interface.js';
import { ExecuteDefinition } from './execute_definition.js';

export class ElCapitanDispatch implements TaskGateway {
  constructor(private readonly tasks: TaskClientInterface, private readonly definition_version_id: string) {}

  async submitRun(run_id: string, signal: AbortSignal): Promise<DispatchOutcome> {
    try {
      const { task } = await this.tasks.submit({
        definition: ExecuteDefinition.reference,
        input: { kind: 'existing_run', run_id },
        idempotency_key: run_id,
        execution_policy: ExecuteDefinition.policy,
      }, { signal });
      this.verifyTask(task, task.id);
      if (task.workflow_run_id !== undefined) {
        return { kind: 'unconfirmed' };
      }
      return { kind: 'accepted', task_id: task.id };
    } catch (error) {
      if (error instanceof APIError && !error.diagnostics.outcome_unknown && [400, 413, 422].includes(error.status)) {
        return { kind: 'rejected' };
      }
      return { kind: 'unconfirmed' };
    }
  }

  async observeTask(task_id: string, signal: AbortSignal): Promise<TaskObservation> {
    const task = await this.tasks.get(task_id, { signal });
    this.verifyTask(task, task_id);
    if (task.status === 'failed' || task.status === 'skipped' || task.status === 'succeeded') {
      return task.status;
    }
    return 'nonterminal';
  }

  private verifyTask(task: TaskExecution, expected_id: string): void {
    if (task.id !== expected_id || task.definition_version_id !== this.definition_version_id ||
        !ExecuteDefinition.matchesReference(task.definition)) {
      throw new Error('Unexpected El Capitan task identity');
    }
  }
}
