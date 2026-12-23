import type { DispatchOutcome, TaskTerminalStatus } from '../run/run_dispatch_interface.js';

export type TaskObservation = 'nonterminal' | TaskTerminalStatus;

export interface TaskGateway {
  submitRun(run_id: string, signal: AbortSignal): Promise<DispatchOutcome>;
  observeTask(task_id: string, signal: AbortSignal): Promise<TaskObservation>;
}
