import type { JsonValue } from '../lib/json.types.js';
import { LocalLimitExceeded } from './execution_budget.js';
import type { ExecutionBudget } from './execution_budget.js';

/**
 * Execution state shared by every model, tool and delegate of one attempt. The SDK can turn a failure into ordinary
 * tool output, so the first fatal failure is kept here and stops the rest of the attempt.
 */
export class RuntimeExecutionControl {
  private readonly active_operations = new Set<Promise<unknown>>();
  private readonly limited_agents = new Set<string>();
  private failure: unknown;

  constructor(readonly execution_budget: ExecutionBudget, private readonly execution_signal: AbortSignal) {}

  /** Throws when the attempt was cancelled, exhausted its root budget or already failed. */
  requireRunning(): void {
    this.execution_signal.throwIfAborted();
    this.execution_budget.checkRoot();
    if (this.failure) {
      throw this.failure;
    }
  }

  /** Runs one tool operation. A delegate's own limit becomes output for its parent. Other errors are fatal. */
  async trackToolOperation(operation: () => Promise<JsonValue>): Promise<JsonValue> {
    const pending = operation();
    this.active_operations.add(pending);
    try {
      return await pending;
    } catch (error) {
      if (error instanceof LocalLimitExceeded) {
        return { error: 'delegation_limit_exceeded' };
      }
      this.failure ??= error;
      throw error;
    } finally {
      this.active_operations.delete(pending);
    }
  }

  recordModelFailure(agent_invocation_id: string, error: unknown): void {
    if (error instanceof LocalLimitExceeded) {
      this.limited_agents.add(agent_invocation_id);
    } else {
      this.failure ??= error;
    }
  }

  hasReachedLimit(agent_invocation_id: string): boolean {
    return this.limited_agents.has(agent_invocation_id);
  }

  /** Waits for operations that are still running, including any they start. */
  async drainActiveOperations(): Promise<void> {
    while (this.active_operations.size) {
      await Promise.allSettled(this.active_operations);
    }
  }
}
