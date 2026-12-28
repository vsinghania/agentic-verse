import { createHash } from 'node:crypto';

import { APIError } from 'el-capitan-sdk';
import type { SuspensionClientInterface, TaskClientInterface, TaskExecution } from 'el-capitan-sdk';

import type { BoundRun, SubmissionPolicy } from '../../run/run.types.js';
import type { DispatchOutcome } from '../../run/run_dispatch_interface.js';
import type { AdmissionWait, TaskGateway, TaskObservation, TaskSubmission } from '../../coordinator/task_gateway_interface.js';
import { SessionAdmissionSuspension } from './session_admission_suspension.js';
import { AgentRunTaskDefinition } from './agent_run_task_definition.js';

export class ElCapitanDispatch implements TaskGateway {
  constructor(
    private readonly task_client: TaskClientInterface,
    private readonly definition_version_id: string,
    private readonly session_definition_id?: string,
    private readonly suspension_client?: SuspensionClientInterface,
  ) {}

  async submitRun(
    run_id: string,
    signal: AbortSignal,
    policy: SubmissionPolicy = AgentRunTaskDefinition.policy,
  ): Promise<TaskSubmission> {
    try {
      const { task } = await this.task_client.submit({
        definition: AgentRunTaskDefinition.reference,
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

  async observeTask(task_id: string, signal: AbortSignal, run: BoundRun): Promise<TaskObservation> {
    const task = await this.task_client.get(task_id, { signal });
    this.verifyTask(task, task_id, run);
    if (task.status === 'suspended') {
      return this.inspectAdmissionWait(task, run, signal);
    }
    if (task.status === 'failed' && task.error_code === 'task_timeout') {
      return 'task_timeout';
    }
    if (task.status === 'failed' || task.status === 'skipped' || task.status === 'succeeded') {
      return task.status;
    }
    return 'nonterminal';
  }

  private async inspectAdmissionWait(task: TaskExecution, run: BoundRun, signal: AbortSignal): Promise<TaskObservation> {
    const session_id = run.session_id;
    if (!session_id || run.source !== 'el_capitan' || !task.suspension || !this.suspension_client ||
        !SessionAdmissionSuspension.matches(task.suspension.request, session_id, run.id)) {
      throw new Error('Unexpected session admission wait');
    }
    const wait = await this.suspension_client.get(task.id, task.suspension.id, { signal });
    if (wait.status !== 'waiting') {
      return 'nonterminal';
    }
    if (wait.id !== task.suspension.id || wait.checkpoint_revision !== task.checkpoint_revision ||
        !SessionAdmissionSuspension.matches(wait.request, session_id, run.id) ||
        !SessionAdmissionSuspension.matches(wait.checkpoint, session_id, run.id)) {
      throw new Error('Unexpected persisted session admission wait');
    }
    return { suspension_id: wait.id, session_id };
  }

  async resumeAdmission(run: BoundRun, wait: AdmissionWait, signal: AbortSignal) {
    if (!this.suspension_client || run.session_id !== wait.session_id || run.source !== 'el_capitan') {
      throw new Error('Invalid session admission resume');
    }
    const key = createHash('sha256').update(JSON.stringify([run.id, run.el_capitan_task_id, wait.suspension_id])).digest('hex');
    const transition = await this.suspension_client.resume(run.el_capitan_task_id, wait.suspension_id, {
      idempotency_key: key,
      input: SessionAdmissionSuspension.marker(wait.session_id, run.id),
    }, { signal });
    if (transition.suspension_id !== wait.suspension_id || transition.status !== 'resumed') {
      throw new Error('Unexpected session admission transition');
    }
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

  private verifyTask(task: TaskExecution, expected_id: string, run?: BoundRun): void {
    const v1 = AgentRunTaskDefinition.matchesVersion(task, this.definition_version_id, 1n);
    const v2 = AgentRunTaskDefinition.matchesVersion(task, this.session_definition_id, 2n);
    const session_task = run?.source === 'el_capitan' && run.session_id !== null;
    if (task.id !== expected_id || !v1 && !v2 || session_task && !v2 || run?.source !== 'el_capitan' && !v1) {
      throw new Error('Unexpected El Capitan task identity');
    }
    if (session_task && (!task.input || typeof task.input !== 'object' || Array.isArray(task.input) ||
        !('kind' in task.input) || task.input.kind !== 'session' ||
        !('session_id' in task.input) || task.input.session_id !== run.session_id)) {
      throw new Error('Unexpected El Capitan session identity');
    }
  }
}
