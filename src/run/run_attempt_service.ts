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
import type { RunAttemptFinalizationServiceInterface } from './run_attempt_finalization_service_interface.js';
import { RunAttemptOwnershipGuard } from './run_attempt_ownership_guard.js';
import type { RunAttemptServiceInterface } from './run_attempt_service_interface.js';
import { RunDeliveryRejected, RunOwnershipLost } from './run_execution_error.js';
import { RunAttemptInvocationRecorder } from './run_attempt_invocation_recorder.js';

type PriorTurnRow = Awaited<ReturnType<RunRepositoryInterface['listPriorTurns']>>[number];

export class RunAttemptService implements RunAttemptServiceInterface {
  private readonly run_attempt_ownership_guard: RunAttemptOwnershipGuard;

  constructor(
    private readonly transactions: TransactionManagerInterface,
    private readonly run_repository: RunRepositoryInterface,
    private readonly run_attempt_repository: RunAttemptRepositoryInterface,
    private readonly invocation_repository: InvocationRepositoryInterface,
    private readonly run_attempt_finalization_service: RunAttemptFinalizationServiceInterface,
    private readonly session_admission: SessionAdmission,
  ) {
    this.run_attempt_ownership_guard = new RunAttemptOwnershipGuard(run_repository, run_attempt_repository);
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async admitAttempt(
    tenant_id: string,
    run_id: string,
    source: RunSource,
    identity: AttemptIdentity,
    execution_signal: AbortSignal,
  ): Promise<AttemptAdmission> {
    const run = await this.run_repository.lockRunState(tenant_id, run_id);
    execution_signal.throwIfAborted();
    if (!run || run.source !== source || run.el_capitan_task_id && run.el_capitan_task_id !== identity.el_capitan_task_id) {
      throw new RunDeliveryRejected();
    }
    const previous = run.active_attempt_id ? await this.run_attempt_repository.findAttempt(run, run.active_attempt_id) : undefined;
    if (previous) {
      this.checkFence(previous, identity);
    }
    if (run.status === 'SUCCEEDED' && run.el_capitan_task_id === identity.el_capitan_task_id) {
      const stored = await this.run_repository.findRun(tenant_id, run_id);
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

    const existing = await this.run_attempt_repository.findEngineAttempt(tenant_id, identity.el_capitan_attempt_id);
    if (existing) {
      throw new RunDeliveryRejected();
    }
    if (run.el_capitan_task_id === null) {
      await this.run_repository.bindTask(run, identity.el_capitan_task_id);
    }
    if (previous?.status === 'RUNNING') {
      await this.run_attempt_finalization_service.finishAttempt(run, previous.id, { status: 'ABANDONED' });
    }

    const attempt = await this.run_attempt_repository.createAttempt(run, identity, (previous?.attempt_number ?? 0) + 1);
    if (!attempt) {
      throw new RunDeliveryRejected();
    }
    await this.run_repository.startRun(run, attempt.id);
    await this.run_repository.appendRunEvent(run, 'attempt.started', attempt.id);
    execution_signal.throwIfAborted();
    return {
      kind: 'admitted',
      run: await this.run_repository.readExecutionRun(run),
      owner: { ...identity, tenant_id, run_id, local_attempt_id: attempt.id, attempt_number: attempt.attempt_number },
    };
  }

  // Earlier turns are immutable while the current run owns the slot. Page without holding any row locks.
  async readCommittedSessionTurns(run: RunRecord, signal: AbortSignal): Promise<CommittedTurn[]> {
    if (!run.session_id || !run.session_sequence) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    const before = BigInt(run.session_sequence);
    const turns: CommittedTurn[] = [];
    let cursor = 0n;
    let bytes = 0;
    while (cursor + 1n < before) {
      signal.throwIfAborted();
      const rows = await this.run_repository.listPriorTurns(run.tenant_id, run.session_id, cursor, before);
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
    const run = await this.run_attempt_ownership_guard.requireCurrentAttemptOwnership(owner, execution_signal);
    const usage: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(result.usage ?? {})) {
      if (value !== undefined) {
        usage[key] = value;
      }
    }
    await this.run_repository.succeedRun(run, result.output, result.final_node_id, result.runtime_context);
    if (run.session) {
      await this.session_admission.finishRun(run.session, run.id, result.final_node_id);
    }
    if (typeof result.output === 'string' && result.streamed) {
      const text = Array.from(result.output).slice(0, 1024).join('');
      await this.run_repository.appendRunEvent(run, 'text.final', owner.local_attempt_id, undefined, {
        text,
        truncated: text !== result.output,
      });
    }
    await this.run_attempt_finalization_service.finishAttempt(run, owner.local_attempt_id, result.usage === undefined
      ? { status: 'SUCCEEDED' }
      : { status: 'SUCCEEDED', usage });
    await this.run_repository.appendRunEvent(run, 'run.succeeded', owner.local_attempt_id);
    execution_signal.throwIfAborted();
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async readCommittedResult(owner: AttemptOwner): Promise<{ output: JsonValue } | undefined> {
    const run = await this.run_repository.lockRunState(owner.tenant_id, owner.run_id);
    if (run?.status !== 'SUCCEEDED' || run.el_capitan_task_id !== owner.el_capitan_task_id ||
        run.active_attempt_id !== owner.local_attempt_id) {
      return undefined;
    }
    const current = await this.run_attempt_repository.findAttempt(run, owner.local_attempt_id);
    if (current?.status !== 'SUCCEEDED' || !this.run_attempt_ownership_guard.matchesIdentity(current, owner)) {
      return undefined;
    }
    const stored = await this.run_repository.findRun(run.tenant_id, run.id);
    return stored && { output: stored.output };
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async commitFailure(
    owner: AttemptOwner,
    error: RunError,
    permanent: boolean,
    execution_signal: AbortSignal,
  ): Promise<void> {
    const run = await this.run_attempt_ownership_guard.requireCurrentAttemptOwnership(owner, execution_signal);
    await this.run_attempt_finalization_service.finishAttempt(run, owner.local_attempt_id, { status: 'FAILED', error });
    if (permanent) {
      await this.run_repository.failRun(run, error);
      if (run.session) {
        await this.session_admission.finishRun(run.session, run.id, null);
      }
      await this.run_repository.appendRunEvent(run, 'run.failed', owner.local_attempt_id, error.code);
    } else {
      await this.run_repository.retryRun(run);
    }
    execution_signal.throwIfAborted();
  }

  @Transactional((service: RunAttemptService) => service.transactions)
  async recordNativeEvent(
    owner: AttemptOwner,
    event: RawEvent & { runtime: RuntimeKind },
    execution_signal: AbortSignal,
  ): Promise<void> {
    const run = await this.run_attempt_ownership_guard.requireCurrentAttemptOwnership(owner, execution_signal);
    await this.run_attempt_repository.appendRawEvents(run, owner.local_attempt_id, { runtime: event.runtime, events: [event] });
    execution_signal.throwIfAborted();
  }

  createInvocationRecorder(owner: AttemptOwner, signal: AbortSignal): InvocationRecorder {
    return new RunAttemptInvocationRecorder(
      this.transactions,
      this.run_repository,
      this.run_attempt_repository,
      this.invocation_repository,
      this.run_attempt_ownership_guard,
      owner,
      signal,
    );
  }

  private checkFence(previous: AttemptView, identity: AttemptIdentity): void {
    if (identity.fencing_token < previous.fencing_token ||
        identity.fencing_token === previous.fencing_token && !this.run_attempt_ownership_guard.matchesIdentity(previous, identity) ||
        identity.fencing_token > previous.fencing_token && identity.el_capitan_attempt_id === previous.el_capitan_attempt_id) {
      throw new RunDeliveryRejected();
    }
  }
}
