import { tool } from '@openai/agents';
import type { Tool } from '@openai/agents';
import { Ajv } from 'ajv';
import { z } from 'zod';

import type { PinnedNode } from '../../agent/agent.types.js';
import { Id } from '../../lib/id.js';
import { JsonData } from '../../lib/json_data.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { ManagedTool, ManagedToolInterface } from '../../tool/managed_tool_interface.js';
import type { ExecutionBudget } from '../execution_budget.js';
import type { Invocation, ToolStart } from '../invocation.types.js';
import { PermanentRuntimeError } from '../runtime_error.js';
import type { RuntimeExecutionContext } from '../runtime.types.js';

export class ManagedMcpTools {
  private readonly definitions = new Map<string, ManagedTool>();
  private readonly validator = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false });

  constructor(
    private readonly tools: ManagedToolInterface,
    private readonly context: RuntimeExecutionContext,
    private readonly budget: ExecutionBudget,
    private readonly history: Invocation[],
    private readonly checkExecution: () => void,
    private readonly track: (operation: () => Promise<JsonValue>) => Promise<JsonValue>,
  ) {}

  async loadTool(id: string): Promise<string> {
    this.checkExecution();
    if (!this.definitions.has(id)) {
      const definition = await this.tools.loadTool(this.context.tenant, id);
      if (!definition) {
        throw new PermanentRuntimeError('unsupported_graph');
      }
      this.validator.compile(definition.schema);
      this.definitions.set(id, definition);
    }
    return this.toolName(id);
  }

  createTool(node: PinnedNode, parent_id: string, id: string): Tool {
    const definition = this.definitions.get(id);
    if (!definition) {
      throw new PermanentRuntimeError('unsupported_graph');
    }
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
    return tool({
      name: this.toolName(definition.id),
      description: definition.description,
      parameters: {
        type: 'object',
        properties,
        required: required.filter((key) => key !== 'idempotency_key'),
        additionalProperties: true,
      },
      strict: false,
      errorFunction: null,
      execute: async (args, _context, details) =>
        this.track(() => this.callTool(node, parent_id, definition, args, details?.toolCall?.callId ?? null)),
    });
  }

  private async callTool(
    node: PinnedNode,
    parent_id: string,
    definition: ManagedTool,
    input: unknown,
    call_id: string | null,
  ) {
    this.checkExecution();
    if (!JsonData.isBounded(input, 32 * 1024) || !input || typeof input !== 'object' || Array.isArray(input) ||
        Object.hasOwn(input, 'idempotency_key')) {
      return { error: 'invalid_arguments' };
    }
    if (!definition.keyed && Object.hasOwn(input, 'retry_of')) {
      return { error: 'invalid_retry' };
    }
    const { retry_of, ...args } = input;
    const id = Id.generate();
    let operation_id = definition.keyed ? id : null;
    let original: (Invocation & ToolStart) | undefined;
    if (retry_of !== undefined) {
      original = this.history.find((row): row is Invocation & ToolStart =>
        row.kind === 'tool' && row.id === retry_of && row.operation_id === row.id &&
        row.node_id === node.node_id && row.tool_id === definition.id
      );
      if (!definition.keyed || !original || JsonData.canonical(original.input) !== JsonData.canonical(args)) {
        return { error: 'invalid_retry' };
      }
      operation_id = original.id;
    }
    const validation = operation_id ? { ...args, idempotency_key: operation_id } : args;
    if (!this.validator.validate(definition.schema, validation)) {
      return { error: 'invalid_arguments' };
    }
    const prepared = await this.tools.prepareTool(this.context.tenant, this.context.subject_id, definition, args);
    if (!prepared || original && original.binding_hash !== prepared.binding_hash) {
      return { error: 'tool_unavailable' };
    }
    this.checkExecution();
    this.budget.reserve(node.node_id, 'tool');
    await this.context.recorder.start(id, {
      kind: 'tool',
      node_id: node.node_id,
      parent_id,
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
    this.checkExecution();
    const outcome = await prepared.invoke(operation_id, this.context.execution_signal);
    await this.context.recorder.finish('tool', id, outcome);
    return outcome.output;
  }

  private toolName(id: string): string {
    return 'tool_' + id.replaceAll('-', '');
  }
}
