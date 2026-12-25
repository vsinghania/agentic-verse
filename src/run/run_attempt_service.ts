import type { SessionAdmission } from '../session/session_service_interface.js';
import type { InvocationRecorder } from '../runtime/invocation_interface.js';
import type { Invocation, InvocationKind, InvocationOutcome, InvocationStart, StreamBatch } from '../runtime/invocation.types.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import type { JsonValue } from '../lib/json.types.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import { PermanentRuntimeError } from '../runtime/runtime_error.js';
import { execution_json } from '../lib/execution_json.schemas.js';
import { MAX_CONTEXT_BYTES, runtime_context } from '../runtime/runtime.schemas.js';
import type { CommittedTurn, RuntimeKind, RuntimeResult } from '../runtime/runtime.types.js';
import type { InvocationRepositoryInterface } from './repositories/invocation_repository_interface.js';
import type { LockedRun, RunAttemptRepositoryInterface, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { AttemptAdmission, AttemptIdentity, AttemptOwner, AttemptView, RunError, RunRecord, RunSource } from './run.types.js';
import { RunDeliveryRejected, RunOwnershipLost } from './run_execution_error.js';

import type { RunAttemptInterface } from './run_attempt_interface.js';

export class RunAttemptService implements RunAttemptInterface {
  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly runs: RunRepositoryInterface,
    private readonly attempts: RunAttemptRepositoryInterface,
    private readonly invocations: InvocationRepositoryInterface,
    private readonly sessions: SessionAdmission,
  ) {}

  @Transactional((service: RunAttemptService) => service.transactions)
  async admitAttempt(
    tenant_id: string,
    run_id: string,
    source: RunSource,
    identity: AttemptIdentity,
    execution_signal: AbortSignal,
  ): Promise<AttemptAdmission> {
    const run = await this.runs.lockRunState(tenant_id, run_id);
    execution_signal.throwIfAborted();
    if (!run || run.source !== source || run.el_capitan_task_id && run.el_capitan_task_id !== identity.task_id) {
      throw new RunDeliveryRejected();
    }
    const previous = run.active_attempt_id ? await this.attempts.findAttempt(run, run.active_attempt_id) : undefined;
    if (previous) {
      this.checkFence(previous, identity);
    }
    if (run.status === 'SUCCEEDED' && run.el_capitan_task_id === identity.task_id) {
      const stored = await this.runs.findRun(tenant_id, run_id);
      if (!stored) {
        throw new RunDeliveryRejected();
      }
      return { kind: 'stored', output: stored.output };
    }
    if (run.status === 'FAILED' || run.session && run.session.active_run_id !== run.id) {
      throw new RunDeliveryRejected();
    }
    if (previous?.fencing_token === identity.fencing_token) {
      throw new RunOwnershipLost();
    }

    const existing = await this.attempts.findEngineAttempt(tenant_id, identity.attempt_id);
    if (existing) {
      throw new RunDeliveryRejected();
    }
    if (run.el_capitan_task_id === null) {
      await this.runs.bindTask(run, identity.task_id);
    }
    if (previous?.status === 'RUNNING') {
      await this.attempts.finishAttempt(run, previous.id, { status: 'ABANDONED' });
      await this.runs.appendRunEvent(run, 'attempt.abandoned', previous.id);
    }

    const attempt = await this.attempts.createAttempt(run, identity, (previous?.attempt_number ?? 0) + 1);
    if (!attempt) {
      throw new RunDeliveryRejected();
    }
    await this.runs.startRun(run, attempt.id);
    await this.runs.appendRunEvent(run, 'attempt.started', attempt.id);
    execution_signal.throwIfAborted();
    return {
      kind: 'admitted',
      run: await this.runs.readExecutionRun(run),
      owner: { ...identity, tenant_id, run_id, local_attempt_id: attempt.id, attempt_number: attempt.attempt_number },
    };
  }

  // Earlier turns are immutable while the current run owns the slot. Page without holding any row locks.
  async readPriorTurns(run: RunRecord, signal: AbortSignal): Promise<CommittedTurn[]> {
    if (!run.session_id || !run.session_sequence) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    const before = BigInt(run.session_sequence);
    const turns: CommittedTurn[] = [];
    let cursor = 0n;
    let bytes = 0;
    while (cursor + 1n < before) {
      signal.throwIfAborted();
      const rows = await this.runs.listPriorTurns(run.tenant_id, run.session_id, cursor, before);
      if (!rows.length) {
        throw new PermanentRuntimeError('invalid_runtime_result');
      }
      for (const row of rows) {
        if (row.sequence !== cursor + 1n) {
          throw new PermanentRuntimeError('invalid_runtime_result');
        }
        cursor = row.sequence;
        if (row.status === 'FAILED' && row.context === null) {
          continue;
        }
        if (row.overflow) {
          throw new PermanentRuntimeError('runtime_limit_exceeded');
        }
        const context = runtime_context.safeParse(row.context);
        const input = execution_json.safeParse(row.input);
        const output = execution_json.safeParse(row.output);
        if (row.status !== 'SUCCEEDED' || !context.success || !input.success || !output.success) {
          throw new PermanentRuntimeError('invalid_runtime_result');
        }
        bytes += Buffer.byteLength(JSON.stringify(context.data));
        if (bytes > MAX_CONTEXT_BYTES) {
          throw new PermanentRuntimeError('runtime_limit_exceeded');
        }
        turns.push({ context: context.data, input: input.data, output: output.data });
      }
    }
    return turns;
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async commitSuccess(owner: AttemptOwner, result: RuntimeResult, execution_signal: AbortSignal): Promise<void> {
    const run = await this.requireOwner(owner, execution_signal);
    const usage: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(result.usage ?? {})) {
      if (value !== undefined) {
        usage[key] = value;
      }
    }
    await this.attempts.finishAttempt(run, owner.local_attempt_id, result.usage === undefined
      ? { status: 'SUCCEEDED' }
      : { status: 'SUCCEEDED', usage });
    await this.runs.succeedRun(run, result.output, result.final_node_id, result.runtime_context);
    if (run.session) {
      await this.sessions.finishRun(run.session, run.id, result.final_node_id);
    }
    if (typeof result.output === 'string' && result.streamed) {
      const text = Array.from(result.output).slice(0, 1024).join('');
      await this.runs.appendRunEvent(run, 'text.final', owner.local_attempt_id, undefined, {
        text,
        truncated: text !== result.output,
      });
    }
    await this.runs.appendRunEvent(run, 'attempt.succeeded', owner.local_attempt_id);
    await this.runs.appendRunEvent(run, 'run.succeeded', owner.local_attempt_id);
    execution_signal.throwIfAborted();
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async readCommittedResult(owner: AttemptOwner): Promise<{ output: JsonValue } | undefined> {
    const run = await this.runs.lockRunState(owner.tenant_id, owner.run_id);
    if (run?.status === 'SUCCEEDED' && run.el_capitan_task_id === owner.task_id &&
        run.active_attempt_id === owner.local_attempt_id) {
      const current = await this.attempts.findAttempt(run, owner.local_attempt_id);
      if (current?.status === 'SUCCEEDED' && this.matchesIdentity(current, owner)) {
        const stored = await this.runs.findRun(run.tenant_id, run.id);
        return stored && { output: stored.output };
      }
    }
    return undefined;
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async commitFailure(
    owner: AttemptOwner,
    error: RunError,
    permanent: boolean,
    execution_signal: AbortSignal,
  ): Promise<void> {
    const run = await this.requireOwner(owner, execution_signal);
    await this.attempts.finishAttempt(run, owner.local_attempt_id, { status: 'FAILED', error });
    await this.runs.appendRunEvent(run, 'attempt.failed', owner.local_attempt_id, error.code);
    if (permanent) {
      await this.runs.failRun(run, error);
      if (run.session) {
        await this.sessions.finishRun(run.session, run.id, null);
      }
      await this.runs.appendRunEvent(run, 'run.failed', owner.local_attempt_id, error.code);
    } else {
      await this.runs.retryRun(run);
    }
    execution_signal.throwIfAborted();
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async recordNativeEvent(
    owner: AttemptOwner,
    event: { runtime: RuntimeKind; event_type: string; payload: JsonValue },
    execution_signal: AbortSignal,
  ): Promise<void> {
    const run = await this.requireOwner(owner, execution_signal);
    if (!await this.attempts.appendRawEvent(run, owner.local_attempt_id, event)) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    execution_signal.throwIfAborted();
  }

  createRecorder(owner: AttemptOwner, signal: AbortSignal): InvocationRecorder {
    return {
      history: () => this.readHistory(owner, signal),
      start: (id, input) => this.startInvocation(owner, signal, id, input),
      finish: (kind, id, result) => this.finishInvocation(owner, signal, kind, id, result),
      flush: (batch) => this.flushBatch(owner, signal, batch),
    };
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  private async readHistory(owner: AttemptOwner, signal: AbortSignal): Promise<Invocation[]> {
    const run = await this.requireOwner(owner, signal);
    const history: Invocation[] = [];
    for (const kind of ['agent', 'tool', 'model'] as const) {
      const rows = await this.invocations.list(run, kind, { limit: 256 });
      if (rows.length > 256) {
        throw new PermanentRuntimeError('runtime_limit_exceeded');
      }
      history.push(...rows);
    }
    if (await this.invocations.countStarts(run) !== history.length) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    signal.throwIfAborted();
    return history.sort((left, right) => left.id.localeCompare(right.id));
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  private async startInvocation(owner: AttemptOwner, signal: AbortSignal, id: string, input: InvocationStart) {
    const run = await this.requireOwner(owner, signal);
    await this.invocations.start(owner, id, input);
    await this.runs.appendRunEvent(run, `${input.kind}.started`, owner.local_attempt_id, undefined, {
      id,
      node_id: input.node_id,
      parent_id: input.parent_id,
    });
    signal.throwIfAborted();
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  private async finishInvocation(
    owner: AttemptOwner,
    signal: AbortSignal,
    kind: InvocationKind,
    id: string,
    result: InvocationOutcome,
  ) {
    const run = await this.requireOwner(owner, signal);
    await this.invocations.finish(owner, kind, id, result);
    const event = result.status === 'COMPLETED' ? 'completed' : result.status === 'FAILED' ? 'failed' : 'unknown';
    await this.runs.appendRunEvent(run, `${kind}.${event}`, owner.local_attempt_id, undefined, {
      id,
      error: result.error ?? null,
    });
    signal.throwIfAborted();
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  private async flushBatch(owner: AttemptOwner, signal: AbortSignal, batch: StreamBatch) {
    const run = await this.requireOwner(owner, signal);
    await this.invocations.appendRawBatch(owner, batch.events);
    if (batch.text) {
      await this.runs.appendRunEvent(run, 'text.delta', owner.local_attempt_id, undefined, {
        model_id: batch.model_id,
        text: batch.text,
      });
    }
    signal.throwIfAborted();
  }

  private async requireOwner(owner: AttemptOwner, execution_signal: AbortSignal): Promise<LockedRun> {
    const run = await this.runs.lockRunState(owner.tenant_id, owner.run_id);
    execution_signal.throwIfAborted();
    if (!run || run.el_capitan_task_id !== owner.task_id || run.status !== 'RUNNING' ||
        run.active_attempt_id !== owner.local_attempt_id || run.session && run.session.active_run_id !== run.id) {
      throw new RunOwnershipLost();
    }
    const current = await this.attempts.findAttempt(run, owner.local_attempt_id);
    if (!current || current.status !== 'RUNNING' || !this.matchesIdentity(current, owner)) {
      throw new RunOwnershipLost();
    }
    return run;
  }

  private checkFence(previous: AttemptView, identity: AttemptIdentity): void {
    if (identity.fencing_token < previous.fencing_token ||
        identity.fencing_token === previous.fencing_token && !this.matchesIdentity(previous, identity) ||
        identity.fencing_token > previous.fencing_token && identity.attempt_id === previous.el_capitan_attempt_id) {
      throw new RunDeliveryRejected();
    }
  }

  private matchesIdentity(previous: AttemptView, identity: AttemptIdentity): boolean {
    return previous.el_capitan_attempt_id === identity.attempt_id && previous.fencing_token === identity.fencing_token &&
      previous.worker_id === identity.worker_id;
  }
}
