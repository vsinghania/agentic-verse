import type { Model, ModelRequest, ModelResponse, StreamEvent } from '@openai/agents';
import { APIError } from 'openai';

import type { PinnedNode } from '../../agent/agent.types.js';
import { Id } from '../../lib/id.js';
import { JsonData } from '../../lib/json_data.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { ExecutionBudget } from '../execution_budget.js';
import type { Usage } from '../invocation.types.js';
import { PermanentRuntimeError } from '../runtime_error.js';
import type { RuntimeExecutionContext } from '../runtime.types.js';
import { ModelEvents } from './model_events.js';

export class ManagedModel implements Model {
  constructor(
    private readonly provider: Model,
    private readonly node: PinnedNode,
    private readonly parent_id: string,
    private readonly context: RuntimeExecutionContext,
    private readonly budget: ExecutionBudget,
    private readonly onFailure: (error: unknown) => void,
    private readonly checkExecution: () => void,
  ) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    const call = await this.start(request);
    let response: ModelResponse;
    try {
      response = await this.provider.getResponse(call.request);
    } catch (error) {
      return this.fail(call.id, call.reserved, error);
    }
    await this.complete(call.id, call.reserved, response.output, response.rawUsage, response.responseId);
    return response;
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const call = await this.start(request);
    const events = new ModelEvents(this.context.recorder, call.id, this.node.node_id === 'root');
    let terminal: StreamEvent | undefined;
    try {
      for await (const event of this.provider.getStreamedResponse(call.request)) {
        this.context.execution_signal.throwIfAborted();
        await events.observe(event);
        if (event.type === 'response_done') {
          terminal = event;
        } else {
          yield event;
        }
      }
    } catch (error) {
      await events.flush();
      return this.fail(call.id, call.reserved, error);
    } finally {
      await events.flush();
    }
    if (terminal?.type !== 'response_done') {
      return this.fail(call.id, call.reserved, new Error('Incomplete model stream'));
    }
    const response = terminal.response;
    await this.complete(call.id, call.reserved, response.output, response.rawUsage, response.id);
    yield terminal;
  }

  private async start(request: ModelRequest) {
    const { execution_signal, recorder } = this.context;
    this.checkExecution();
    let reserved: number;
    try {
      reserved = this.budget.reserve(this.node.node_id, 'model');
    } catch (error) {
      this.onFailure(error);
      throw error;
    }
    const id = Id.generate();
    const input = this.snapshot({
      instructions: request.systemInstructions,
      input: request.input,
      tools: request.tools,
      output: request.outputType,
      max_output_tokens: reserved,
    }, 128 * 1024);
    await recorder.start(id, {
      kind: 'model',
      node_id: this.node.node_id,
      parent_id: this.parent_id,
      model: this.node.runtime.model,
      input,
    });
    this.checkExecution();
    return {
      id,
      reserved,
      request: {
        ...request,
        signal: request.signal ? AbortSignal.any([execution_signal, request.signal]) : execution_signal,
        modelSettings: {
          ...request.modelSettings,
          maxTokens: reserved,
          preserveRawUsage: true,
          store: false,
          retry: { maxRetries: 0 },
        },
      },
    };
  }

  private async complete(
    id: string,
    reserved: number,
    output: unknown,
    raw: Record<string, unknown> | undefined,
    response_id: string | undefined,
  ) {
    const usage: Usage = {
      input_tokens: this.tokens(raw?.input_tokens),
      output_tokens: this.tokens(raw?.output_tokens),
      total_tokens: this.tokens(raw?.total_tokens),
    };
    let result: JsonValue;
    try {
      result = this.snapshot(output, 64 * 1024);
    } catch (error) {
      await this.context.recorder.finish('model', id, {
        status: 'FAILED',
        output: { truncated: true },
        error: 'invalid_model_response',
        usage,
      });
      this.onFailure(error);
      throw error;
    }
    await this.context.recorder.finish('model', id, {
      status: 'COMPLETED',
      output: result,
      usage,
      ...(response_id && /^[A-Za-z0-9_-]{1,128}$/.test(response_id) ? { response_id } : {}),
    });
    try {
      this.budget.finishModel(this.node.node_id, reserved, usage);
    } catch (error) {
      this.onFailure(error);
      throw error;
    }
  }

  private async fail(id: string, reserved: number, error: unknown): Promise<never> {
    this.context.execution_signal.throwIfAborted();
    const status = error instanceof APIError ? error.status : undefined;
    const definitive = status !== undefined && status >= 400 && status < 500 && status !== 408;
    await this.context.recorder.finish('model', id, {
      status: definitive ? 'FAILED' : 'UNKNOWN',
      output: null,
      error: definitive ? 'provider_rejected' : 'provider_unconfirmed',
    });
    this.budget.finishModel(this.node.node_id, reserved, null);
    if (definitive && status !== 429 && status !== 409) {
      const failure = new PermanentRuntimeError('unsupported_graph', { cause: error });
      this.onFailure(failure);
      throw failure;
    }
    this.onFailure(error);
    throw error;
  }

  private tokens(value: unknown): number | null {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647
      ? value
      : null;
  }

  private snapshot(value: unknown, bytes: number): JsonValue {
    const data: unknown = JSON.parse(JSON.stringify(value, (key, item) =>
      key === 'providerData' || key === 'provider_data' ? undefined : item
    ));
    if (!JsonData.isBounded(data, bytes)) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return data;
  }
}
