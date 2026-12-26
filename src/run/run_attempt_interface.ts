import type { JsonValue } from '../lib/json.types.js';
import type { InvocationRecorder } from '../runtime/invocation_interface.js';
import type { RawEvent } from '../runtime/invocation.types.js';
import type { CommittedTurn, RuntimeKind, RuntimeResult } from '../runtime/runtime.types.js';
import type { AttemptAdmission, AttemptIdentity, AttemptOwner, RunError, RunRecord, RunSource } from './run.types.js';

export interface RunAttemptInterface {
  admitAttempt(
    tenant_id: string,
    run_id: string,
    source: RunSource,
    identity: AttemptIdentity,
    execution_signal: AbortSignal,
  ): Promise<AttemptAdmission>;
  readPriorTurns(run: RunRecord, signal: AbortSignal): Promise<CommittedTurn[]>;
  commitSuccess(owner: AttemptOwner, result: RuntimeResult, execution_signal: AbortSignal): Promise<void>;
  readCommittedResult(owner: AttemptOwner): Promise<{ output: JsonValue } | undefined>;
  commitFailure(owner: AttemptOwner, error: RunError, permanent: boolean, execution_signal: AbortSignal): Promise<void>;
  createRecorder(owner: AttemptOwner, signal: AbortSignal): InvocationRecorder;
  recordNativeEvent(
    owner: AttemptOwner,
    event: RawEvent & { runtime: RuntimeKind },
    execution_signal: AbortSignal,
  ): Promise<void>;
}
