import { Agent, MaxTurnsExceededError, ModelBehaviorError, OpenAIProvider, RunContext, Runner, tool, UserError } from '@openai/agents';
import OpenAI from 'openai';
import type { AgentInputItem, FunctionTool, JsonSchemaDefinition, ModelProvider, Tool } from '@openai/agents';
import { Ajv } from 'ajv';
import { z } from 'zod';

import type { PinnedGraph, PinnedNode } from '../../agent/agent.types.js';
import { Id } from '../../lib/id.js';
import { JsonData } from '../../lib/json_data.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { ManagedToolInterface } from '../../tool/managed_tool_interface.js';
import { ExecutionBudget, LocalLimitExceeded } from '../execution_budget.js';
import type { Invocation } from '../invocation.types.js';
import { PermanentRuntimeError } from '../runtime_error.js';
import type { RuntimeAdapter } from '../runtime_interface.js';
import type { RuntimeExecutionContext, RuntimeRequest, RuntimeResult } from '../runtime.types.js';
import { ManagedMcpTools } from './managed_mcp_tools.js';
import { ManagedModel } from './managed_model.js';
import { OpenAiHistory } from './openai_history.js';
import { RecoveryContext } from './recovery_context.js';

type AgentOutput = 'text' | JsonSchemaDefinition;
type Edge = PinnedGraph['edges'][number];
type ToolCallDetails = Parameters<FunctionTool['invoke']>[2];
const delegation_input = z.strictObject({ input: z.string() });
type DelegationInput = z.infer<typeof delegation_input>;

interface Delegation {
  parent: PinnedNode;
  parent_id: string;
  child: PinnedNode;
  name: string;
}

export class OpenAiRuntime implements RuntimeAdapter {
  constructor(private readonly provider: ModelProvider, private readonly tools: ManagedToolInterface) {}

  static create(api_key: string, tools: ManagedToolInterface): OpenAiRuntime {
    const client = new OpenAI({ apiKey: api_key, maxRetries: 0, logLevel: 'off' });
    return new OpenAiRuntime(new OpenAIProvider({ openAIClient: client }), tools);
  }

  async execute(request: RuntimeRequest, context: RuntimeExecutionContext): Promise<RuntimeResult> {
    const graph = request.graph;
    this.validateGraph(graph, request.entry_node_id);
    const history = await context.recorder.history();
    const attempt = new OpenAiAttempt(this.provider, this.tools, graph, context, history);
    const prior = request.history && OpenAiHistory.restore(request.history);
    const text = this.serializeInput(request.input, prior);
    const result = await attempt.run(text, prior);
    return { final_node_id: request.entry_node_id, streamed: true, ...result };
  }

  private serializeInput(input: JsonValue, prior: AgentInputItem[] | undefined): string {
    if (typeof input === 'string') {
      return input;
    }
    // PostgreSQL JSONB can reorder object fields. Session retries need the same original text.
    return prior ? OpenAiHistory.serializeInput(input) : JSON.stringify(input);
  }

  private validateGraph(graph: PinnedGraph, entry_node_id: string) {
    if (entry_node_id !== 'root' || graph.nodes.some((node) => node.runtime.kind !== 'openai_agents')) {
      throw new PermanentRuntimeError('unsupported_graph');
    }
    const targets = new Set(['root']);
    for (const edge of graph.edges) {
      if (edge.kind !== 'delegation' || edge.to_node_id !== edge.from_node_id + '/' + edge.placement ||
          targets.has(edge.to_node_id)) {
        throw new PermanentRuntimeError('unsupported_graph');
      }
      targets.add(edge.to_node_id);
    }
    if (targets.size !== graph.nodes.length || graph.nodes.some((node) => !targets.has(node.node_id))) {
      throw new PermanentRuntimeError('unsupported_graph');
    }
  }
}

class OpenAiAttempt {
  private readonly budget: ExecutionBudget;
  private readonly recovery: RecoveryContext;
  private readonly mcp: ManagedMcpTools;
  private readonly validator = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false });
  private readonly active = new Set<Promise<unknown>>();
  private readonly local_limits = new Set<string>();
  private failure: unknown;

  constructor(
    private readonly provider: ModelProvider,
    tools: ManagedToolInterface,
    private readonly graph: PinnedGraph,
    private readonly context: RuntimeExecutionContext,
    history: Invocation[],
  ) {
    this.budget = new ExecutionBudget(graph, history);
    this.recovery = new RecoveryContext(context.attempt_number, history);
    this.mcp = new ManagedMcpTools(
      tools,
      context,
      this.budget,
      history,
      () => this.checkExecution(),
      (operation) => this.track(operation),
    );
  }

  async run(text: string, prior?: AgentInputItem[]) {
    await this.loadDefinitions();
    const root = this.node('root');
    const id = await this.startAgent(root, text, null, null);
    try {
      const agent = await this.buildAgent(root, id, prior !== undefined);
      const runner = new Runner({ tracingDisabled: true, traceIncludeSensitiveData: false });
      const current = this.recovery.input(root, text);
      const input: string | AgentInputItem[] = prior ? [...prior, { role: 'user', content: current }] : current;
      const result = await runner.run(agent, input, {
        stream: true,
        ...(prior ? { reasoningItemIdPolicy: 'omit' as const } : {}),
        maxTurns: root.limits.max_turns ?? 12,
        signal: this.context.execution_signal,
      });
      for await (const _event of result) {
        // The managed model persists observations before passing them to the SDK.
      }
      await result.completed;
      this.checkExecution();
      const output = this.validateOutput(root, result.finalOutput);
      // SDK output contains this execution's generated items only, including parent-visible tool results.
      const items = result.output;
      if (prior && items.length !== result.newItems.length) {
        // The SDK can omit orphaned calls from continuation output. Reject incomplete turns.
        throw new PermanentRuntimeError('invalid_runtime_result');
      }
      const runtime_context = prior && OpenAiHistory.capture(text, items, output);
      await this.context.recorder.finish('agent', id, { status: 'COMPLETED', output });
      return { output, runtime_context };
    } catch (error) {
      while (this.active.size) {
        await Promise.allSettled(this.active);
      }
      this.context.execution_signal.throwIfAborted();
      await this.context.recorder.finish('agent', id, { status: 'FAILED', output: null, error: 'agent_failed' });
      this.checkExecution();
      if (error instanceof MaxTurnsExceededError) {
        throw new PermanentRuntimeError('runtime_limit_exceeded', { cause: error });
      }
      if (error instanceof UserError || error instanceof ModelBehaviorError || error instanceof SyntaxError) {
        throw new PermanentRuntimeError('invalid_runtime_result', { cause: error });
      }
      throw error;
    }
  }

  private async loadDefinitions() {
    for (const node of this.graph.nodes) {
      const names = new Set<string>();
      for (const edge of this.graph.edges) {
        if (edge.from_node_id === node.node_id) {
          if (names.has(edge.placement)) {
            throw new PermanentRuntimeError('unsupported_graph');
          }
          names.add(edge.placement);
        }
      }
      if (node.output_schema) {
        this.validator.compile(node.output_schema);
      }
      for (const permission of node.tools) {
        const name = await this.mcp.loadTool(permission.tool_id);
        if (names.has(name)) {
          throw new PermanentRuntimeError('unsupported_graph');
        }
        names.add(name);
      }
    }
  }

  private node(id: string): PinnedNode {
    const node = this.graph.nodes.find((candidate) => candidate.node_id === id);
    if (!node) {
      throw new PermanentRuntimeError('unsupported_graph');
    }
    return node;
  }

  private async startAgent(node: PinnedNode, input: string, parent_id: string | null, origin_tool_id: string | null) {
    this.checkExecution();
    this.budget.reserve(node.node_id, 'agent');
    const id = Id.generate();
    await this.context.recorder.start(id, {
      kind: 'agent',
      node_id: node.node_id,
      agent_id: node.agent_id,
      agent_version_id: node.agent_version_id,
      parent_id,
      origin_tool_id,
      input,
    });
    return id;
  }

  private async buildAgent(node: PinnedNode, id: string, session = false): Promise<Agent<unknown, AgentOutput>> {
    const available: Tool[] = [];
    for (const permission of node.tools) {
      available.push(this.mcp.createTool(node, id, permission.tool_id));
    }
    for (const edge of this.graph.edges) {
      if (edge.from_node_id === node.node_id) {
        available.push(this.delegateTool(node, id, edge));
      }
    }
    const provider = await this.provider.getModel(node.runtime.model);
    const model = new ManagedModel(
      provider,
      node,
      id,
      this.context,
      this.budget,
      (error) => this.recordModelFailure(id, error),
      () => this.checkExecution(),
    );
    const outputType: AgentOutput = node.output_schema
      ? {
        type: 'json_schema',
        name: 'answer',
        strict: true,
        schema: {
          type: 'object',
          properties: node.output_schema.properties,
          required: node.output_schema.required,
          additionalProperties: false,
          ...(node.output_schema.description ? { description: node.output_schema.description } : {}),
        },
      }
      : 'text';
    return new Agent<unknown, AgentOutput>({
      name: node.node_id.replaceAll('/', '_'),
      instructions: this.recovery.instructions(node),
      model,
      modelSettings: {
        ...(session ? { providerData: { include: ['reasoning.encrypted_content'] } } : {}),
        ...(node.runtime.kind === 'openai_agents' && node.runtime.temperature !== undefined
          ? { temperature: node.runtime.temperature }
          : {}),
        retry: { maxRetries: 0 },
      },
      outputType,
      tools: available,
    });
  }

  private delegateTool(node: PinnedNode, parent_id: string, edge: Edge): Tool {
    const child = this.node(edge.to_node_id);
    return tool({
      name: edge.placement,
      description: edge.description ?? `Delegate a specific task to ${edge.placement}.`,
      parameters: delegation_input,
      errorFunction: null,
      execute: async (args, run_context, details) => this.track(() =>
        this.executeDelegation({ parent: node, parent_id, child, name: edge.placement }, args, run_context, details)),
    });
  }

  private async executeDelegation(
    delegation: Delegation,
    args: DelegationInput,
    run_context: RunContext | undefined,
    details: ToolCallDetails,
  ): Promise<JsonValue> {
    if (!JsonData.isBounded(args, 32 * 1024)) {
      return { error: 'invalid_arguments' };
    }
    const tool_id = await this.startDelegation(delegation, args, details?.toolCall?.callId ?? null);
    let agent_id: string | undefined;
    let output: JsonValue;
    try {
      agent_id = await this.startAgent(delegation.child, args.input, delegation.parent_id, tool_id);
      output = await this.runDelegate(delegation, agent_id, args, run_context, details);
    } catch (error) {
      return this.failDelegation(tool_id, agent_id, error);
    }
    await this.context.recorder.finish('agent', agent_id, { status: 'COMPLETED', output });
    await this.context.recorder.finish('tool', tool_id, { status: 'COMPLETED', output });
    return output;
  }

  private async startDelegation(delegation: Delegation, args: DelegationInput, call_id: string | null) {
    this.checkExecution();
    this.budget.reserve(delegation.parent.node_id, 'tool');
    const id = Id.generate();
    await this.context.recorder.start(id, {
      kind: 'tool',
      name: delegation.name,
      node_id: delegation.parent.node_id,
      parent_id: delegation.parent_id,
      input: args,
      call_id,
      tool_id: null,
      server_id: null,
      retry_safety: 'unknown',
      operation_id: null,
      retry_of: null,
      binding_hash: null,
    });
    return id;
  }

  private async runDelegate(
    delegation: Delegation,
    agent_id: string,
    args: DelegationInput,
    run_context: RunContext | undefined,
    details: ToolCallDetails,
  ): Promise<JsonValue> {
    const child = delegation.child;
    let output: JsonValue | undefined;
    const agent = await this.buildAgent(child, agent_id);
    const delegate = agent.asTool({
      toolName: delegation.name,
      customOutputExtractor: (result) => {
        output = this.validateOutput(child, result.finalOutput);
        return typeof output === 'string' ? output : JSON.stringify(output);
      },
      inputBuilder: () => this.recovery.input(child, args.input),
      runConfig: { tracingDisabled: true, traceIncludeSensitiveData: false },
      runOptions: { maxTurns: child.limits.max_turns ?? 12, signal: this.context.execution_signal },
    });
    this.checkExecution();
    await delegate.invoke(run_context ?? new RunContext(), JSON.stringify(args), details);
    // The SDK can turn a child's model failure into ordinary tool output.
    if (this.local_limits.has(agent_id)) {
      throw new LocalLimitExceeded();
    }
    this.checkExecution();
    if (output === undefined) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return output;
  }

  // The parent can recover from a child limit. Every other failure ends the attempt.
  private async failDelegation(tool_id: string, agent_id: string | undefined, error: unknown): Promise<JsonValue> {
    const limited = error instanceof MaxTurnsExceededError || error instanceof LocalLimitExceeded ||
      agent_id !== undefined && this.local_limits.has(agent_id);
    const code = limited ? 'delegation_limit_exceeded' : 'delegation_failed';
    const failed = { status: 'FAILED' as const, output: { error: code }, error: code };
    if (agent_id) {
      await this.context.recorder.finish('agent', agent_id, failed);
    }
    await this.context.recorder.finish('tool', tool_id, failed);
    if (limited) {
      return failed.output;
    }
    throw error;
  }

  private async track(operation: () => Promise<JsonValue>): Promise<JsonValue> {
    const pending = operation();
    this.active.add(pending);
    try {
      return await pending;
    } catch (error) {
      if (error instanceof LocalLimitExceeded) {
        return { error: 'delegation_limit_exceeded' };
      }
      this.failure ??= error;
      throw error;
    } finally {
      this.active.delete(pending);
    }
  }

  private recordModelFailure(id: string, error: unknown) {
    if (error instanceof LocalLimitExceeded) {
      this.local_limits.add(id);
    } else {
      this.failure ??= error;
    }
  }

  private checkExecution() {
    this.context.execution_signal.throwIfAborted();
    this.budget.checkRoot();
    if (this.failure) {
      throw this.failure;
    }
  }

  private validateOutput(node: PinnedNode, value: unknown): JsonValue {
    if (!JsonData.isBounded(value, 32 * 1024) ||
        (node.output_schema ? !this.validator.validate(node.output_schema, value) : typeof value !== 'string')) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return value;
  }
}
