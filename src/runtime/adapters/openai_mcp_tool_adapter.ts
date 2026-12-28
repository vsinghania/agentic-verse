import { tool } from '@openai/agents';
import type { Tool } from '@openai/agents';
import { Ajv } from 'ajv';
import { z } from 'zod';

import type { PinnedNode } from '../../agent/agent.types.js';
import { Id } from '../../lib/id.js';
import { JsonData } from '../../lib/json_data.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { ManagedTool, ManagedToolInterface } from '../../tool/managed_tool_interface.js';
import type { RuntimeExecutionControl } from '../runtime_execution_control.js';
import type { Invocation, ToolStart } from '../invocation.types.js';
import { PermanentRuntimeError } from '../runtime_error.js';
import type { RuntimeExecutionContext } from '../runtime.types.js';

const MAX_ARGUMENT_BYTES = 32 * 1024;

type RecordedToolCall = Invocation & ToolStart;

/** Exposes pinned MCP tools to the SDK and gates each call on authorization, budget and durable intent. */
export class OpenAiMcpToolAdapter {
  private readonly tool_definitions = new Map<string, ManagedTool>();
  private readonly validator = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false });

  constructor(
    private readonly managed_tool_provider: ManagedToolInterface,
    private readonly context: RuntimeExecutionContext,
    private readonly execution_control: RuntimeExecutionControl,
    private readonly invocation_history: Invocation[],
  ) {}

  async loadTool(id: string): Promise<string> {
    this.execution_control.requireRunning();
    if (!this.tool_definitions.has(id)) {
      const definition = await this.managed_tool_provider.loadTool(this.context.tenant, id);
      if (!definition) {
        throw new PermanentRuntimeError('unsupported_graph');
      }
      this.validator.compile(definition.schema);
      this.tool_definitions.set(id, definition);
    }
    return this.toolName(id);
  }

  createTool(node: PinnedNode, agent_invocation_id: string, id: string): Tool {
    const definition = this.tool_definitions.get(id);
    if (!definition) {
      throw new PermanentRuntimeError('unsupported_graph');
    }
    return tool({
      name: this.toolName(definition.id),
      description: definition.description,
      parameters: this.createModelParameters(definition),
      strict: false,
      errorFunction: null,
      execute: async (args, _context, details) => this.execution_control.trackToolOperation(() =>
        this.callTool(node, agent_invocation_id, definition, args, details?.toolCall?.callId ?? null)),
    });
  }

  private createModelParameters(definition: ManagedTool) {
    const schema = definition.schema;
    const properties = { ...z.record(z.string(), z.record(z.string(), z.unknown())).parse(schema.properties) };
    const required = z.array(z.string()).parse(schema.required ?? []);
    // Even an optional key stays hidden, because callTool rejects any value the model supplies.
    delete properties.idempotency_key;
    if (definition.keyed) {
      properties.retry_of = {
        type: 'string',
        description: 'Only for a deliberate retry, select the original invocation from your recovery facts.',
      };
    }
    return {
      type: 'object' as const,
      properties,
      required: required.filter((key) => key !== 'idempotency_key'),
      additionalProperties: true as const,
    };
  }

  private async callTool(
    node: PinnedNode,
    agent_invocation_id: string,
    definition: ManagedTool,
    input: unknown,
    call_id: string | null,
  ): Promise<JsonValue> {
    this.execution_control.requireRunning();
    if (!this.isArguments(input)) {
      return { error: 'invalid_arguments' };
    }
    const { retry_of, ...args } = input;
    const is_retry = Object.hasOwn(input, 'retry_of');
    const original = is_retry ? this.findRetriedCall(node, definition, retry_of, args) : undefined;
    if (is_retry && !original) {
      return { error: 'invalid_retry' };
    }

    const tool_invocation_id = Id.generate();
    const operation_id = this.selectOperationId(definition, tool_invocation_id, original);
    const validation = operation_id ? { ...args, idempotency_key: operation_id } : args;
    if (!this.validator.validate(definition.schema, validation)) {
      return { error: 'invalid_arguments' };
    }
    const prepared = await this.managed_tool_provider.prepareTool(
      this.context.tenant,
      this.context.subject_id,
      definition,
      args,
    );
    if (!prepared || original && original.binding_hash !== prepared.binding_hash) {
      return { error: 'tool_unavailable' };
    }

    this.execution_control.requireRunning();
    this.execution_control.execution_budget.reserve(node.node_id, 'tool');
    await this.context.recorder.recordInvocationStart(tool_invocation_id, {
      kind: 'tool',
      node_id: node.node_id,
      parent_id: agent_invocation_id,
      input: args,
      name: definition.name,
      tool_id: definition.id,
      server_id: definition.server_id,
      call_id,
      retry_safety: definition.retry_safety,
      operation_id,
      retry_of: original?.id ?? null,
      binding_hash: prepared.binding_hash,
    });
    this.execution_control.requireRunning();
    const outcome = await prepared.invoke(operation_id, this.context.execution_signal);
    await this.context.recorder.recordInvocationOutcome('tool', tool_invocation_id, outcome);
    return outcome.output;
  }

  // The runtime owns the idempotency key, so the model may never supply one.
  private isArguments(input: unknown): input is Record<string, JsonValue> {
    return JsonData.isBounded(input, MAX_ARGUMENT_BYTES) && input !== null && typeof input === 'object' &&
      !Array.isArray(input) && !Object.hasOwn(input, 'idempotency_key');
  }

  /** Finds the original keyed call from the same placement and tool with identical arguments. */
  private findRetriedCall(
    node: PinnedNode,
    definition: ManagedTool,
    retry_of: JsonValue | undefined,
    args: Record<string, JsonValue>,
  ): RecordedToolCall | undefined {
    if (!definition.keyed) {
      return undefined;
    }
    const original = this.invocation_history.find((row): row is RecordedToolCall =>
      row.kind === 'tool' && row.id === retry_of && row.operation_id === row.id &&
      row.node_id === node.node_id && row.tool_id === definition.id
    );
    return original && JsonData.canonical(original.input) === JsonData.canonical(args) ? original : undefined;
  }

  private selectOperationId(
    definition: ManagedTool,
    tool_invocation_id: string,
    original: RecordedToolCall | undefined,
  ): string | null {
    if (original) {
      return original.id;
    }
    return definition.keyed ? tool_invocation_id : null;
  }

  private toolName(id: string): string {
    return 'tool_' + id.replaceAll('-', '');
  }
}
