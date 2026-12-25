import type { JsonValue } from '../lib/json.types.js';
import { PermanentRuntimeError } from '../runtime/runtime_error.js';
import type { RuntimeAdapter } from '../runtime/runtime_interface.js';
import { runtime_observation, runtime_result } from '../runtime/runtime.schemas.js';
import type { RuntimeKind, RuntimeObservation, RuntimeResult } from '../runtime/runtime.types.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { AttemptIdentity, AttemptOwner, RunError, RunRecord, RunSource } from './run.types.js';
import type { RunAttemptInterface } from './run_attempt_interface.js';
import { RunDeliveryRejected, RunOwnershipLost } from './run_execution_error.js';
import type { RunExecutionInterface } from './run_execution_interface.js';

export class RunExecution implements RunExecutionInterface {
  constructor(private readonly attempts: RunAttemptInterface, private readonly runtime: RuntimeAdapter) {}

  async executeRun(
    context: TenantIdentity,
    run_id: string,
    source: RunSource,
    identity: AttemptIdentity,
    execution_signal: AbortSignal,
  ): Promise<{ run_id: string; output: JsonValue }> {
    execution_signal.throwIfAborted();
    const admitted = await this.attempts.admitAttempt(context.tenant_id, run_id, source, identity, execution_signal);
    if (admitted.kind === 'stored') {
      return { run_id, output: admitted.output };
    }

    let result: RuntimeResult;
    try {
      result = await this.executeRuntime(context, admitted.run, admitted.owner, execution_signal);
    } catch (error) {
      execution_signal.throwIfAborted();
      if (error instanceof RunOwnershipLost) {
        throw error;
      }
      const failure = this.classifyFailure(error);
      await this.attempts.commitFailure(admitted.owner, failure, error instanceof PermanentRuntimeError, execution_signal);
      if (error instanceof PermanentRuntimeError) {
        throw new RunDeliveryRejected({ cause: error });
      }
      throw new Error('Runtime attempt failed', { cause: error });
    }

    execution_signal.throwIfAborted();
    try {
      await this.attempts.commitSuccess(admitted.owner, result, execution_signal);
    } catch (error) {
      execution_signal.throwIfAborted();
      const stored = await this.attempts.readCommittedResult(admitted.owner);
      if (stored) {
        return { run_id, output: stored.output };
      }
      throw error;
    }
    return { run_id, output: result.output };
  }

  private async executeRuntime(
    tenant: TenantIdentity,
    run: RunRecord,
    owner: AttemptOwner,
    execution_signal: AbortSignal,
  ): Promise<RuntimeResult> {
    execution_signal.throwIfAborted();
    const entry = run.graph.nodes.find((node) => node.node_id === run.entry_node_id);
    if (!entry) {
      throw new Error('Pinned entry node is missing');
    }
    const history = run.session_id ? await this.attempts.readPriorTurns(run, execution_signal) : undefined;
    execution_signal.throwIfAborted();
    const result = await this.runtime.execute(
      {
        graph: run.graph,
        entry_node_id: run.entry_node_id,
        input: run.input,
        ...(history ? { history } : {}),
      },
      {
        tenant,
        tenant_id: run.tenant_id,
        subject_id: run.subject_id,
        run_id: run.id,
        attempt_id: owner.local_attempt_id,
        attempt_number: owner.attempt_number,
        recorder: this.attempts.createRecorder(owner, execution_signal),
        execution_signal,
        recordNativeEvent: (event) => this.recordObservation(owner, entry.runtime.kind, event, execution_signal),
      },
    );
    const parsed = runtime_result.safeParse(result);
    if (!parsed.success) {
      throw new PermanentRuntimeError('invalid_runtime_result', { cause: parsed.error });
    }
    if ((run.session_id !== null) !== (parsed.data.runtime_context !== undefined) ||
        run.session_id && parsed.data.final_node_id !== run.entry_node_id) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    if (!run.graph.nodes.some((node) => node.node_id === parsed.data.final_node_id)) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return parsed.data;
  }

  private async recordObservation(
    owner: AttemptOwner,
    runtime: RuntimeKind,
    event: RuntimeObservation,
    execution_signal: AbortSignal,
  ): Promise<void> {
    const parsed = runtime_observation.safeParse(event);
    if (!parsed.success) {
      throw new PermanentRuntimeError('invalid_runtime_result', { cause: parsed.error });
    }
    const payload: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(parsed.data.counters)) {
      if (value !== undefined) {
        payload[key] = value;
      }
    }
    await this.attempts.recordNativeEvent(owner, { runtime, event_type: parsed.data.event_type, payload }, execution_signal);
  }

  private classifyFailure(error: unknown): RunError {
    if (error instanceof PermanentRuntimeError && error.code === 'runtime_unavailable') {
      return { code: 'runtime_unavailable', message: 'The selected runtime is unavailable' };
    }
    if (error instanceof PermanentRuntimeError && error.code === 'invalid_runtime_result') {
      return { code: 'invalid_runtime_result', message: 'The runtime produced an invalid result' };
    }
    if (error instanceof PermanentRuntimeError && error.code === 'runtime_limit_exceeded') {
      return { code: error.code, message: 'The run exceeded its execution limits' };
    }
    if (error instanceof PermanentRuntimeError && error.code === 'unsupported_graph') {
      return { code: error.code, message: 'The pinned graph requires unsupported runtime capabilities' };
    }
    return { code: 'runtime_failed', message: 'The runtime attempt failed' };
  }
}
