import type { DispatchOutcome } from '../run/run_dispatch_interface.js';
import type { BoundRun, TaskTerminalObservation, SubmissionPolicy } from '../run/run.types.js';

export interface AdmissionWait {
  suspension_id: string;
  session_id: string;
}

export type TaskObservation = 'nonterminal' | TaskTerminalObservation | AdmissionWait;

export interface TaskSubmission {
  outcome: DispatchOutcome;
  error?: unknown;
}

export interface TaskGateway {
  submitRun(run_id: string, signal: AbortSignal, policy: SubmissionPolicy): Promise<TaskSubmission>;
  observeTask(task_id: string, signal: AbortSignal, run: BoundRun): Promise<TaskObservation>;
  resumeAdmission?(run: BoundRun, wait: AdmissionWait, signal: AbortSignal): Promise<void>;
}
