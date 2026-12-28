import type { Model, ModelRequest, ModelResponse, StreamEvent } from '@openai/agents';
import { APIError } from 'openai';

import type { PinnedNode } from '../../agent/agent.types.js';
import { Id } from '../../lib/id.js';
import { JsonData } from '../../lib/json_data.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { RuntimeExecutionControl } from '../runtime_execution_control.js';
import type { ModelReservation } from '../execution_budget.js';
import type { Usage } from '../invocation.types.js';
import { PermanentRuntimeError } from '../runtime_error.js';
import type { RuntimeExecutionContext } from '../runtime.types.js';
import { OpenAiModelEventBuffer } from './openai_model_event_buffer.js';

const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;

/** Gates every provider call on budget and durable intent, and records its outcome before the SDK sees it. */
export class OpenAiManagedModel implements Model {
  constructor(
    private readonly provider_model: Model,
    private readonly node: PinnedNode,
    private readonly agent_invocation_id: string,
    private readonly context: RuntimeExecutionContext,
    private readonly execution_control: RuntimeExecutionControl,
  ) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    const call = await this.start(request);
    let usage: Usage | null = null;
    try {
      const response = await this.provider_model.getResponse(call.request)
        .catch((error: unknown) => this.fail(call.model_invocation_id, error));
      usage = this.readUsage(response.rawUsage);
      await this.complete(call.model_invocation_id, response.output, usage, response.responseId);
      return response;
    } finally {
      this.settle(call.reserved, usage);
    }
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const call = await this.start(request);
    const events = new OpenAiModelEventBuffer(this.context.recorder, call.model_invocation_id, this.node.node_id === 'root');
    let terminal: Extract<StreamEvent, { type: 'response_done' }> | undefined;
    let usage: Usage | null = null;
    try {
      try {
        for await (const event of this.provider_model.getStreamedResponse(call.request)) {
          this.context.execution_signal.throwIfAborted();
          await events.bufferEvent(event);
          if (event.type === 'response_done') {
            terminal = event;
          } else {
            yield event;
          }
        }
      } catch (error) {
        await events.flushEvents();
        return await this.fail(call.model_invocation_id, error);
      }
      await events.flushEvents();
      if (!terminal) {
        return await this.fail(call.model_invocation_id, new Error('Incomplete model stream'));
      }
      const response = terminal.response;
      usage = this.readUsage(response.rawUsage);
      await this.complete(call.model_invocation_id, response.output, usage, response.id);
    } finally {
      try {
        await events.flushEvents();
      } finally {
        this.settle(call.reserved, usage);
      }
    }
    yield terminal;
  }

  // Budget first, then durable intent. Only then may the request leave the process.
  private async start(request: ModelRequest) {
    this.execution_control.requireRunning();
    const projection = {
      instructions: request.systemInstructions,
      input: request.input,
      tools: request.tools,
      output: request.outputType,
    };
    // Text and JSON only. Allow one token per UTF-8 byte plus framing, including tool and output schemas.
    const estimated_input_tokens = Buffer.byteLength(JSON.stringify(projection)) + 32;
    const reserved = this.reserveBudget(estimated_input_tokens);

    const model_invocation_id = Id.generate();
    try {
      const snapshot = {
        ...projection,
        estimated_input_tokens,
        max_output_tokens: reserved.output_tokens,
      };
      await this.recordIntent(model_invocation_id, snapshot);
      this.execution_control.requireRunning();
    } catch (error) {
      this.recordFailure(error);
      this.settle(reserved, null);
      throw error;
    }
    return { model_invocation_id, reserved, request: this.boundRequest(request, reserved) };
  }

  private reserveBudget(estimated_input_tokens: number): ModelReservation {
    try {
      return this.execution_control.execution_budget.reserveModel(this.node.node_id, estimated_input_tokens);
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  private async recordIntent(model_invocation_id: string, snapshot: { input: ModelRequest['input'] }): Promise<void> {
    if (Buffer.byteLength(JSON.stringify(snapshot)) > MAX_REQUEST_BYTES) {
      throw new PermanentRuntimeError('runtime_limit_exceeded');
    }
    const input = this.snapshot({ ...snapshot, input: this.auditItems(snapshot.input) }, MAX_REQUEST_BYTES);
    await this.context.recorder.recordInvocationStart(model_invocation_id, {
      kind: 'model',
      node_id: this.node.node_id,
      parent_id: this.agent_invocation_id,
      model: this.node.runtime.model,
      input,
    });
  }

  private boundRequest(request: ModelRequest, reserved: ModelReservation): ModelRequest {
    const { execution_signal } = this.context;
    return {
      ...request,
      signal: request.signal ? AbortSignal.any([execution_signal, request.signal]) : execution_signal,
      modelSettings: {
        ...request.modelSettings,
        maxTokens: reserved.output_tokens,
        preserveRawUsage: true,
        store: false,
        retry: { maxRetries: 0 },
      },
    };
  }

  private async complete(
    model_invocation_id: string,
    output: ModelResponse['output'],
    usage: Usage,
    response_id: string | undefined,
  ) {
    let result: JsonValue;
    try {
      result = this.snapshot(this.auditItems(output), MAX_RESPONSE_BYTES);
    } catch (error) {
      await this.context.recorder.recordInvocationOutcome('model', model_invocation_id, {
        status: 'FAILED',
        output: { truncated: true },
        error: 'invalid_model_response',
        usage,
      });
      this.recordFailure(error);
      throw error;
    }
    await this.context.recorder.recordInvocationOutcome('model', model_invocation_id, {
      status: 'COMPLETED',
      output: result,
      usage,
      ...(response_id && /^[A-Za-z0-9_-]{1,128}$/.test(response_id) ? { response_id } : {}),
    });
  }

  private settle(reserved: ModelReservation, usage: Usage | null) {
    try {
      this.execution_control.execution_budget.finishModel(this.node.node_id, reserved, usage);
    } catch (error) {
      this.recordFailure(error);
      throw error;
    }
  }

  private async fail(model_invocation_id: string, error: unknown): Promise<never> {
    this.context.execution_signal.throwIfAborted();
    const status = error instanceof APIError ? error.status : undefined;
    const definitive = status !== undefined && status >= 400 && status < 500 && status !== 408;
    await this.context.recorder.recordInvocationOutcome('model', model_invocation_id, {
      status: definitive ? 'FAILED' : 'UNKNOWN',
      output: null,
      error: definitive ? 'provider_rejected' : 'provider_unconfirmed',
    });
    if (definitive && status !== 429 && status !== 409) {
      const failure = new PermanentRuntimeError('unsupported_graph', { cause: error });
      this.recordFailure(failure);
      throw failure;
    }
    this.recordFailure(error);
    throw error;
  }

  private recordFailure(error: unknown): void {
    this.execution_control.recordModelFailure(this.agent_invocation_id, error);
  }

  private readUsage(raw: Record<string, unknown> | undefined): Usage {
    return {
      input_tokens: this.tokens(raw?.input_tokens),
      output_tokens: this.tokens(raw?.output_tokens),
      total_tokens: this.tokens(raw?.total_tokens),
    };
  }

  private tokens(value: unknown): number | null {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647
      ? value
      : null;
  }

  private auditItems(items: ModelRequest['input'] | ModelResponse['output']) {
    if (!Array.isArray(items)) {
      return items;
    }
    // Reasoning summaries and encrypted continuation belong outside inspection and recovery facts.
    return items.map((item) => item.type === 'reasoning' ? { type: item.type } : item);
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
