import { Transactional } from '../lib/decorators/transaction_decorators.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { InvocationRecorder } from '../runtime/invocation_interface.js';
import type {
  Invocation, InvocationKind, InvocationOutcome, InvocationStart, StreamBatch,
} from '../runtime/invocation.types.js';
import { PermanentRuntimeError } from '../runtime/runtime_error.js';
import type { RunAttemptOwnershipGuard } from './run_attempt_ownership_guard.js';
import type { InvocationRepositoryInterface } from './repositories/invocation_repository_interface.js';
import type { RunAttemptRepositoryInterface, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { AttemptOwner } from './run.types.js';

const MAX_INVOCATIONS_PER_KIND = 256;

/** Records invocations for one attempt. Every operation proves ownership inside its own short transaction. */
export class RunAttemptInvocationRecorder implements InvocationRecorder {
  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly run_repository: RunRepositoryInterface,
    private readonly run_attempt_repository: RunAttemptRepositoryInterface,
    private readonly invocation_repository: InvocationRepositoryInterface,
    private readonly run_attempt_ownership_guard: RunAttemptOwnershipGuard,
    private readonly attempt_owner: AttemptOwner,
    private readonly execution_signal: AbortSignal,
  ) {}

  @Transactional((recorder: RunAttemptInvocationRecorder) => recorder.transactions)
  async readInvocationHistory(): Promise<Invocation[]> {
    const run = await this.run_attempt_ownership_guard.requireCurrentAttemptOwnership(this.attempt_owner, this.execution_signal);
    const history: Invocation[] = [];
    for (const kind of ['agent', 'tool', 'model'] as const) {
      const rows = await this.invocation_repository.list(run, kind, { limit: MAX_INVOCATIONS_PER_KIND });
      if (rows.length > MAX_INVOCATIONS_PER_KIND) {
        throw new PermanentRuntimeError('runtime_limit_exceeded');
      }
      history.push(...rows);
    }
    // A durable start without its row means the recovery facts are incomplete.
    if (await this.invocation_repository.countStarts(run) !== history.length) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    this.execution_signal.throwIfAborted();
    return history.sort((left, right) => left.id.localeCompare(right.id));
  }

  @Transactional((recorder: RunAttemptInvocationRecorder) => recorder.transactions)
  async recordInvocationStart(id: string, input: InvocationStart): Promise<void> {
    const run = await this.run_attempt_ownership_guard.requireCurrentAttemptOwnership(this.attempt_owner, this.execution_signal);
    await this.invocation_repository.start(this.attempt_owner, id, input);
    await this.run_repository.appendRunEvent(run, `${input.kind}.started`, this.attempt_owner.local_attempt_id, undefined, {
      id,
      node_id: input.node_id,
      parent_id: input.parent_id,
    });
    this.execution_signal.throwIfAborted();
  }

  @Transactional((recorder: RunAttemptInvocationRecorder) => recorder.transactions)
  async recordInvocationOutcome(kind: InvocationKind, id: string, result: InvocationOutcome): Promise<void> {
    const run = await this.run_attempt_ownership_guard.requireCurrentAttemptOwnership(this.attempt_owner, this.execution_signal);
    await this.invocation_repository.finish(this.attempt_owner, kind, id, result);
    const event = this.terminalEvent(result.status);
    await this.run_repository.appendRunEvent(run, `${kind}.${event}`, this.attempt_owner.local_attempt_id, undefined, {
      id,
      error: result.error ?? null,
    });
    this.execution_signal.throwIfAborted();
  }

  @Transactional((recorder: RunAttemptInvocationRecorder) => recorder.transactions)
  async recordStreamBatch(batch: StreamBatch): Promise<void> {
    const run = await this.run_attempt_ownership_guard.requireCurrentAttemptOwnership(this.attempt_owner, this.execution_signal);
    await this.run_attempt_repository.appendRawEvents(run, this.attempt_owner.local_attempt_id, batch);
    if (batch.text) {
      await this.run_repository.appendRunEvent(run, 'text.delta', this.attempt_owner.local_attempt_id, undefined, {
        model_id: batch.model_id,
        text: batch.text,
      });
    }
    this.execution_signal.throwIfAborted();
  }

  private terminalEvent(status: InvocationOutcome['status']): 'completed' | 'failed' | 'unknown' {
    if (status === 'COMPLETED') {
      return 'completed';
    }
    return status === 'FAILED' ? 'failed' : 'unknown';
  }
}
