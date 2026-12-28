import type { JsonValue } from '../lib/json.types.js';
import { PermanentRuntimeError } from '../runtime/runtime_error.js';
import type { RuntimeRegistryInterface } from '../runtime/runtime_registry_interface.js';
import { runtime_observation, runtime_result } from '../runtime/runtime.schemas.js';
import type { RuntimeKind, RuntimeObservation, RuntimeRequest, RuntimeResult } from '../runtime/runtime.types.js';
import type { TenantIdentity } from '../tenant/tenant.types.js';
import type { AttemptIdentity, AttemptOwner, RunError, RunRecord, RunSource } from './run.types.js';
import type { RunAttemptServiceInterface } from './run_attempt_service_interface.js';
import { RunDeliveryRejected, RunOwnershipLost } from './run_execution_error.js';
import type { RunExecutorInterface } from './run_executor_interface.js';

/** Admits, executes and commits one fenced attempt. The caller reports success only after the result commits. */
export class RunExecutor implements RunExecutorInterface {
  constructor(
    private readonly run_attempt_service: RunAttemptServiceInterface,
    private readonly runtime_registry: RuntimeRegistryInterface,
  ) {}

  async executeRun(
    context: TenantIdentity,
    run_id: string,
    source: RunSource,
    identity: AttemptIdentity,
    execution_signal: AbortSignal,
  ): Promise<{ run_id: string; output: JsonValue }> {
    execution_signal.throwIfAborted();
    const admitted = await this.run_attempt_service.admitAttempt(context.tenant_id, run_id, source, identity, execution_signal);
    if (admitted.kind === 'stored') {
      return { run_id, output: admitted.output };
    }

    const { run, owner } = admitted;
    const result = await this.executeAttempt(context, run, owner, execution_signal);
    execution_signal.throwIfAborted();
    const output = await this.commitSuccess(owner, result, execution_signal);
    return { run_id, output };
  }

  private async executeAttempt(
    tenant: TenantIdentity,
    run: RunRecord,
    owner: AttemptOwner,
    execution_signal: AbortSignal,
  ): Promise<RuntimeResult> {
    try {
      const result = await this.executeRuntime(tenant, run, owner, execution_signal);
      return this.validateResult(run, result);
    } catch (error) {
      return this.failAttempt(owner, error, execution_signal);
    }
  }

  // A cancelled or replaced attempt must leave the run to its next owner.
  private async failAttempt(owner: AttemptOwner, error: unknown, execution_signal: AbortSignal): Promise<never> {
    execution_signal.throwIfAborted();
    if (error instanceof RunOwnershipLost) {
      throw error;
    }
    const permanent = error instanceof PermanentRuntimeError;
    await this.run_attempt_service.commitFailure(owner, this.classifyFailure(error), permanent, execution_signal);
    if (permanent) {
      throw new RunDeliveryRejected({ cause: error });
    }
    throw new Error('Runtime attempt failed', { cause: error });
  }

  // A failed commit is never a runtime failure. It may have committed before its response was lost.
  private async commitSuccess(
    owner: AttemptOwner,
    result: RuntimeResult,
    execution_signal: AbortSignal,
  ): Promise<JsonValue> {
    try {
      await this.run_attempt_service.commitSuccess(owner, result, execution_signal);
      return result.output;
    } catch (error) {
      execution_signal.throwIfAborted();
      const stored = await this.run_attempt_service.readCommittedResult(owner);
      if (stored) {
        return stored.output;
      }
      throw error;
    }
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
    // The pinned version selects the runtime. A stored result never reaches this lookup.
    const runtime_adapter = this.runtime_registry.requireAdapter(entry.runtime.kind);
    const history = run.session_id ? await this.run_attempt_service.readCommittedSessionTurns(run, execution_signal) : undefined;
    execution_signal.throwIfAborted();

    const request: RuntimeRequest = {
      graph: run.graph,
      entry_node_id: run.entry_node_id,
      input: run.input,
      ...(history ? { history } : {}),
    };
    return runtime_adapter.execute(request, {
      tenant,
      tenant_id: run.tenant_id,
      subject_id: run.subject_id,
      run_id: run.id,
      attempt_id: owner.local_attempt_id,
      attempt_number: owner.attempt_number,
      recorder: this.run_attempt_service.createInvocationRecorder(owner, execution_signal),
      execution_signal,
      recordNativeEvent: (event) => this.recordObservation(owner, entry.runtime.kind, event, execution_signal),
    });
  }

  private validateResult(run: RunRecord, result: RuntimeResult): RuntimeResult {
    const parsed = runtime_result.safeParse(result);
    if (!parsed.success) {
      throw new PermanentRuntimeError('invalid_runtime_result', { cause: parsed.error });
    }
    const { final_node_id, runtime_context } = parsed.data;
    const is_session = run.session_id !== null;
    const has_expected_context = is_session === (runtime_context !== undefined);
    // Native delegation returns control to the entry agent, so a session always continues from it.
    const has_expected_controller = is_session
      ? final_node_id === run.entry_node_id
      : run.graph.nodes.some((node) => node.node_id === final_node_id);
    if (!has_expected_context || !has_expected_controller) {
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
    await this.run_attempt_service.recordNativeEvent(owner, { runtime, event_type: parsed.data.event_type, payload }, execution_signal);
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
