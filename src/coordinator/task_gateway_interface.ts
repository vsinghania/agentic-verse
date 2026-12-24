import type { DispatchOutcome } from '../run/run_dispatch_interface.js';
import type { TaskTerminalObservation, SubmissionPolicy } from '../run/run.types.js';

export type TaskObservation = 'nonterminal' | TaskTerminalObservation;

export interface TaskSubmission {
  outcome: DispatchOutcome;
  error?: unknown;
}

export interface TaskGateway {
  submitRun(run_id: string, signal: AbortSignal, policy: SubmissionPolicy): Promise<TaskSubmission>;
  observeTask(task_id: string, signal: AbortSignal): Promise<TaskObservation>;
}
