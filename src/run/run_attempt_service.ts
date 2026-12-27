import type { SessionAdmission } from '../session/session_service_interface.js';
import type { InvocationRecorder } from '../runtime/invocation_interface.js';
import type { RawEvent } from '../runtime/invocation.types.js';
import { Transactional } from '../lib/decorators/transaction_decorators.js';
import type { JsonValue } from '../lib/json.types.js';
import type { TransactionManagerInterface } from '../platform/transaction/transaction_interface.js';
import { PermanentRuntimeError } from '../runtime/runtime_error.js';
import { execution_json } from '../lib/execution_json.schemas.js';
import { MAX_CONTEXT_BYTES, runtime_context } from '../runtime/runtime.schemas.js';
import type { CommittedTurn, RuntimeKind, RuntimeResult } from '../runtime/runtime.types.js';
import type { InvocationRepositoryInterface } from './repositories/invocation_repository_interface.js';
import type { RunAttemptRepositoryInterface, RunRepositoryInterface } from './repositories/run_repository_interface.js';
import type { AttemptAdmission, AttemptIdentity, AttemptOwner, AttemptView, RunError, RunRecord, RunSource } from './run.types.js';
import type { AttemptFinalizationInterface } from './attempt_finalization_interface.js';
import { AttemptOwnership } from './attempt_ownership.js';
import type { RunAttemptInterface } from './run_attempt_interface.js';
import { RunDeliveryRejected, RunOwnershipLost } from './run_execution_error.js';
import { RunInvocationRecorder } from './run_invocation_recorder.js';

type PriorTurnRow = Awaited<ReturnType<RunRepositoryInterface['listPriorTurns']>>[number];

export class RunAttemptService implements RunAttemptInterface {
  private readonly ownership: AttemptOwnership;

  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly runs: RunRepositoryInterface,
    private readonly attempts: RunAttemptRepositoryInterface,
    private readonly invocations: InvocationRepositoryInterface,
    private readonly finalization: AttemptFinalizationInterface,
    private readonly sessions: SessionAdmission,
  ) {
    this.ownership = new AttemptOwnership(runs, attempts);
  }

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
    const holds_session_slot = !run.session || run.session.active_run_id === run.id;
    if (run.status === 'FAILED' || !holds_session_slot) {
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
      await this.finalization.finishAttempt(run, previous.id, { status: 'ABANDONED' });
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
        const turn = this.decodeCommittedTurn(row);
        bytes += Buffer.byteLength(JSON.stringify(turn.context));
        if (bytes > MAX_CONTEXT_BYTES) {
          throw new PermanentRuntimeError('runtime_limit_exceeded');
        }
        turns.push(turn);
      }
    }
    return turns;
  }

  private decodeCommittedTurn(row: PriorTurnRow): CommittedTurn {
    const context = runtime_context.safeParse(row.context);
    const input = execution_json.safeParse(row.input);
    const output = execution_json.safeParse(row.output);
    if (row.status !== 'SUCCEEDED' || !context.success || !input.success || !output.success) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return { context: context.data, input: input.data, output: output.data };
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async commitSuccess(owner: AttemptOwner, result: RuntimeResult, execution_signal: AbortSignal): Promise<void> {
    const run = await this.ownership.requireOwner(owner, execution_signal);
    const usage: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(result.usage ?? {})) {
      if (value !== undefined) {
        usage[key] = value;
      }
    }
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
    await this.finalization.finishAttempt(run, owner.local_attempt_id, result.usage === undefined
      ? { status: 'SUCCEEDED' }
      : { status: 'SUCCEEDED', usage });
    await this.runs.appendRunEvent(run, 'run.succeeded', owner.local_attempt_id);
    execution_signal.throwIfAborted();
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async readCommittedResult(owner: AttemptOwner): Promise<{ output: JsonValue } | undefined> {
    const run = await this.runs.lockRunState(owner.tenant_id, owner.run_id);
    if (run?.status !== 'SUCCEEDED' || run.el_capitan_task_id !== owner.task_id ||
        run.active_attempt_id !== owner.local_attempt_id) {
      return undefined;
    }
    const current = await this.attempts.findAttempt(run, owner.local_attempt_id);
    if (current?.status !== 'SUCCEEDED' || !this.ownership.matchesIdentity(current, owner)) {
      return undefined;
    }
    const stored = await this.runs.findRun(run.tenant_id, run.id);
    return stored && { output: stored.output };
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async commitFailure(
    owner: AttemptOwner,
    error: RunError,
    permanent: boolean,
    execution_signal: AbortSignal,
  ): Promise<void> {
    const run = await this.ownership.requireOwner(owner, execution_signal);
    await this.finalization.finishAttempt(run, owner.local_attempt_id, { status: 'FAILED', error });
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
    event: RawEvent & { runtime: RuntimeKind },
    execution_signal: AbortSignal,
  ): Promise<void> {
    const run = await this.ownership.requireOwner(owner, execution_signal);
    await this.attempts.appendRawEvents(run, owner.local_attempt_id, { runtime: event.runtime, events: [event] });
    execution_signal.throwIfAborted();
  }

  createRecorder(owner: AttemptOwner, signal: AbortSignal): InvocationRecorder {
    return new RunInvocationRecorder(
      this.transactions,
      this.runs,
      this.attempts,
      this.invocations,
      this.ownership,
      owner,
      signal,
    );
  }

  private checkFence(previous: AttemptView, identity: AttemptIdentity): void {
    if (identity.fencing_token < previous.fencing_token ||
        identity.fencing_token === previous.fencing_token && !this.ownership.matchesIdentity(previous, identity) ||
        identity.fencing_token > previous.fencing_token && identity.attempt_id === previous.el_capitan_attempt_id) {
      throw new RunDeliveryRejected();
    }
  }
}
