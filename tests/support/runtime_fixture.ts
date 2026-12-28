import { PermanentRuntimeError } from '../../src/runtime/runtime_error.js';
import type { RuntimeAdapter } from '../../src/runtime/runtime_interface.js';
import { RuntimeRegistry } from '../../src/runtime/runtime_registry.js';
import type { RuntimeExecutionContext, RuntimeRequest, RuntimeResult } from '../../src/runtime/runtime.types.js';

export class RuntimeFixture implements RuntimeAdapter {
  readonly invocations: { request: RuntimeRequest; context: RuntimeExecutionContext }[] = [];
  readonly registry = new RuntimeRegistry([{ kind: 'openai_agents', adapter: this }]);

  constructor(private readonly beforeResult?: (context: RuntimeExecutionContext, call: number, request: RuntimeRequest) => Promise<void>) {}

  async execute(request: RuntimeRequest, context: RuntimeExecutionContext): Promise<RuntimeResult> {
    this.invocations.push({ request, context });
    await context.recordNativeEvent({ event_type: 'fixture.started', counters: {} });
    await this.beforeResult?.(context, this.invocations.length, request);
    context.execution_signal.throwIfAborted();
    if (request.input === 'permanent') {
      throw new PermanentRuntimeError('runtime_failed');
    }
    if (request.input === 'exhaust') {
      throw new Error('retryable fixture error');
    }
    return {
      output: request.input,
      final_node_id: request.entry_node_id,
      usage: { total_tokens: 2 },
      ...(request.history ? { runtime_context: { fixture: request.input } } : {}),
    };
  }
}
