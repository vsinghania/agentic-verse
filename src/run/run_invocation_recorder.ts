import { Transactional } from '../lib/decorators/transaction_decorators.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import type { InvocationRecorder } from '../runtime/invocation_interface.js';
import type {
  Invocation, InvocationKind, InvocationOutcome, InvocationStart, StreamBatch,
} from '../runtime/invocation.types.js';
import { PermanentRuntimeError } from '../runtime/runtime_error.js';
import type { AttemptOwnership } from './attempt_ownership.js';
import type { InvocationRepositoryInterface } from './repositories/invocation_repository_interface.js';
import type { RunAttemptRepositoryInterface, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { AttemptOwner } from './run.types.js';

const MAX_INVOCATIONS_PER_KIND = 256;

/** Records invocations for one attempt. Every operation proves ownership inside its own short transaction. */
export class RunInvocationRecorder implements InvocationRecorder {
  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly runs: RunRepositoryInterface,
    private readonly attempts: RunAttemptRepositoryInterface,
    private readonly invocations: InvocationRepositoryInterface,
    private readonly ownership: AttemptOwnership,
    private readonly owner: AttemptOwner,
    private readonly execution_signal: AbortSignal,
  ) {}

  @Transactional((recorder: RunInvocationRecorder) => recorder.transactions)
  async history(): Promise<Invocation[]> {
    const run = await this.ownership.requireOwner(this.owner, this.execution_signal);
    const history: Invocation[] = [];
    for (const kind of ['agent', 'tool', 'model'] as const) {
      const rows = await this.invocations.list(run, kind, { limit: MAX_INVOCATIONS_PER_KIND });
      if (rows.length > MAX_INVOCATIONS_PER_KIND) {
        throw new PermanentRuntimeError('runtime_limit_exceeded');
      }
      history.push(...rows);
    }
    // A durable start without its row means the recovery facts are incomplete.
    if (await this.invocations.countStarts(run) !== history.length) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    this.execution_signal.throwIfAborted();
    return history.sort((left, right) => left.id.localeCompare(right.id));
  }

  @Transactional((recorder: RunInvocationRecorder) => recorder.transactions)
  async start(id: string, input: InvocationStart): Promise<void> {
    const run = await this.ownership.requireOwner(this.owner, this.execution_signal);
    await this.invocations.start(this.owner, id, input);
    await this.runs.appendRunEvent(run, `${input.kind}.started`, this.owner.local_attempt_id, undefined, {
      id,
      node_id: input.node_id,
      parent_id: input.parent_id,
    });
    this.execution_signal.throwIfAborted();
  }

  @Transactional((recorder: RunInvocationRecorder) => recorder.transactions)
  async finish(kind: InvocationKind, id: string, result: InvocationOutcome): Promise<void> {
    const run = await this.ownership.requireOwner(this.owner, this.execution_signal);
    await this.invocations.finish(this.owner, kind, id, result);
    const event = this.terminalEvent(result.status);
    await this.runs.appendRunEvent(run, `${kind}.${event}`, this.owner.local_attempt_id, undefined, {
      id,
      error: result.error ?? null,
    });
    this.execution_signal.throwIfAborted();
  }

  @Transactional((recorder: RunInvocationRecorder) => recorder.transactions)
  async flush(batch: StreamBatch): Promise<void> {
    const run = await this.ownership.requireOwner(this.owner, this.execution_signal);
    await this.attempts.appendRawEvents(run, this.owner.local_attempt_id, batch);
    if (batch.text) {
      await this.runs.appendRunEvent(run, 'text.delta', this.owner.local_attempt_id, undefined, {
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
