import type { DispatchOutcome } from '../run/run_dispatch_interface.js';
import type { TaskTerminalStatus } from '../run/run.types.js';

export type TaskObservation = 'nonterminal' | TaskTerminalStatus;

export interface TaskSubmission {
  outcome: DispatchOutcome;
  error?: unknown;
}

export interface TaskGateway {
  submitRun(run_id: string, signal: AbortSignal): Promise<TaskSubmission>;
  observeTask(task_id: string, signal: AbortSignal): Promise<TaskObservation>;
}
