import {
  Agent, MaxTurnsExceededError, ModelBehaviorError, RunContext, Runner, tool, UserError,
} from '@openai/agents';
import type {
  AgentInputItem, FunctionTool, JsonSchemaDefinition, ModelProvider, ModelSettings, Tool,
} from '@openai/agents';
import { Ajv } from 'ajv';
import { z } from 'zod';

import type { PinnedGraph, PinnedNode } from '../../agent/agent.types.js';
import { Id } from '../../lib/id.js';
import { JsonData } from '../../lib/json_data.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { ManagedToolInterface } from '../../tool/managed_tool_interface.js';
import { AttemptControl } from '../attempt_control.js';
import { ExecutionBudget, LocalLimitExceeded } from '../execution_budget.js';
import type { Invocation } from '../invocation.types.js';
import { PermanentRuntimeError } from '../runtime_error.js';
import type { RuntimeExecutionContext, RuntimeResult } from '../runtime.types.js';
import { ManagedMcpTools } from './managed_mcp_tools.js';
import { ManagedModel } from './managed_model.js';
import { OpenAiHistory } from './openai_history.js';
import { RecoveryContext } from './recovery_context.js';

const DEFAULT_MAX_TURNS = 12;
const MAX_VALUE_BYTES = 32 * 1024;
const TRACING_DISABLED = { tracingDisabled: true, traceIncludeSensitiveData: false } as const;

type AgentOutput = 'text' | JsonSchemaDefinition;
type AttemptResult = Pick<RuntimeResult, 'output' | 'runtime_context'>;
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

/** Runs the pinned graph once through the SDK. The root controls the result and delegates run as its tools. */
export class OpenAiAttempt {
  private readonly control: AttemptControl;
  private readonly recovery: RecoveryContext;
  private readonly mcp: ManagedMcpTools;
  private readonly validator = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false });

  constructor(
    private readonly provider: ModelProvider,
    tools: ManagedToolInterface,
    private readonly graph: PinnedGraph,
    private readonly context: RuntimeExecutionContext,
    history: Invocation[],
  ) {
    this.control = new AttemptControl(new ExecutionBudget(graph, history), context.execution_signal);
    this.recovery = new RecoveryContext(context.attempt_number, history);
    this.mcp = new ManagedMcpTools(tools, context, this.control, history);
  }

  /** Runs the root agent. A session supplies its prior dialogue and receives this turn's context to commit. */
  async run(text: string, prior?: AgentInputItem[]): Promise<AttemptResult> {
    await this.loadDefinitions();
    const root = this.requireNode('root');
    const id = await this.startAgent(root, text, null, null);
    try {
      const result = await this.executeRoot(root, id, text, prior);
      await this.context.recorder.finish('agent', id, { status: 'COMPLETED', output: result.output });
      return result;
    } catch (error) {
      return await this.failRoot(id, error);
    }
  }

  private async executeRoot(
    root: PinnedNode,
    id: string,
    text: string,
    prior: AgentInputItem[] | undefined,
  ): Promise<AttemptResult> {
    const agent = await this.buildAgent(root, id, prior !== undefined);
    const runner = new Runner(TRACING_DISABLED);
    const current = this.recovery.input(root, text);
    const input: string | AgentInputItem[] = prior ? [...prior, { role: 'user', content: current }] : current;
    const result = await runner.run(agent, input, {
      stream: true,
      ...(prior ? { reasoningItemIdPolicy: 'omit' as const } : {}),
      maxTurns: this.resolveMaxTurns(root),
      signal: this.context.execution_signal,
    });
    for await (const _event of result) {
      // The managed model persists observations before passing them to the SDK.
    }
    await result.completed;
    this.control.requireRunning();

    const output = this.validateOutput(root, result.finalOutput);
    // SDK output contains this execution's generated items only, including parent-visible tool results.
    const items = result.output;
    if (prior && items.length !== result.newItems.length) {
      // The SDK can omit orphaned calls from continuation output. Reject incomplete turns.
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return { output, runtime_context: prior && OpenAiHistory.capture(text, items, output) };
  }

  // Outstanding operations record their own outcomes before the root failure is persisted and classified.
  private async failRoot(id: string, error: unknown): Promise<never> {
    await this.control.drain();
    this.context.execution_signal.throwIfAborted();
    await this.context.recorder.finish('agent', id, { status: 'FAILED', output: null, error: 'agent_failed' });
    // An earlier fatal failure explains this one better than the SDK's own error.
    this.control.requireRunning();
    if (error instanceof MaxTurnsExceededError) {
      throw new PermanentRuntimeError('runtime_limit_exceeded', { cause: error });
    }
    if (error instanceof UserError || error instanceof ModelBehaviorError || error instanceof SyntaxError) {
      throw new PermanentRuntimeError('invalid_runtime_result', { cause: error });
    }
    throw error;
  }

  // Placements and tools share one namespace per agent. Every schema must compile before the first provider call.
  private async loadDefinitions(): Promise<void> {
    for (const node of this.graph.nodes) {
      const names = new Set<string>();
      for (const edge of this.delegationsFrom(node)) {
        this.claimName(names, edge.placement);
      }
      if (node.output_schema) {
        this.validator.compile(node.output_schema);
      }
      for (const permission of node.tools) {
        this.claimName(names, await this.mcp.loadTool(permission.tool_id));
      }
    }
  }

  private claimName(names: Set<string>, name: string): void {
    if (names.has(name)) {
      throw new PermanentRuntimeError('unsupported_graph');
    }
    names.add(name);
  }

  private delegationsFrom(node: PinnedNode): Edge[] {
    return this.graph.edges.filter((edge) => edge.from_node_id === node.node_id);
  }

  private requireNode(id: string): PinnedNode {
    const node = this.graph.nodes.find((candidate) => candidate.node_id === id);
    if (!node) {
      throw new PermanentRuntimeError('unsupported_graph');
    }
    return node;
  }

  private async startAgent(node: PinnedNode, input: string, parent_id: string | null, origin_tool_id: string | null) {
    this.control.requireRunning();
    this.control.budget.reserve(node.node_id, 'agent');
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
    const tools = this.createTools(node, id);
    const provider = await this.provider.getModel(node.runtime.model);
    return new Agent<unknown, AgentOutput>({
      name: node.node_id.replaceAll('/', '_'),
      instructions: this.recovery.instructions(node),
      model: new ManagedModel(provider, node, id, this.context, this.control),
      modelSettings: this.createModelSettings(node, session),
      outputType: this.createOutputType(node),
      tools,
    });
  }

  private createTools(node: PinnedNode, agent_id: string): Tool[] {
    const tools: Tool[] = [];
    for (const permission of node.tools) {
      tools.push(this.mcp.createTool(node, agent_id, permission.tool_id));
    }
    for (const edge of this.delegationsFrom(node)) {
      tools.push(this.createDelegateTool(node, agent_id, edge));
    }
    return tools;
  }

  // A session keeps encrypted reasoning, so a later turn can continue without provider storage.
  private createModelSettings(node: PinnedNode, session: boolean): ModelSettings {
    const settings: ModelSettings = { retry: { maxRetries: 0 } };
    if (session) {
      settings.providerData = { include: ['reasoning.encrypted_content'] };
    }
    if (node.runtime.kind === 'openai_agents' && node.runtime.temperature !== undefined) {
      settings.temperature = node.runtime.temperature;
    }
    return settings;
  }

  private createOutputType(node: PinnedNode): AgentOutput {
    const schema = node.output_schema;
    if (!schema) {
      return 'text';
    }
    return {
      type: 'json_schema',
      name: 'answer',
      strict: true,
      schema: {
        type: 'object',
        properties: schema.properties,
        required: schema.required,
        additionalProperties: false,
        ...(schema.description ? { description: schema.description } : {}),
      },
    };
  }

  private resolveMaxTurns(node: PinnedNode): number {
    return node.limits.max_turns ?? DEFAULT_MAX_TURNS;
  }

  private createDelegateTool(node: PinnedNode, parent_id: string, edge: Edge): Tool {
    const child = this.requireNode(edge.to_node_id);
    return tool({
      name: edge.placement,
      description: edge.description ?? `Delegate a specific task to ${edge.placement}.`,
      parameters: delegation_input,
      errorFunction: null,
      execute: async (args, run_context, details) => this.control.track(() =>
        this.executeDelegation({ parent: node, parent_id, child, name: edge.placement }, args, run_context, details)),
    });
  }

  private async executeDelegation(
    delegation: Delegation,
    args: DelegationInput,
    run_context: RunContext | undefined,
    details: ToolCallDetails,
  ): Promise<JsonValue> {
    if (!JsonData.isBounded(args, MAX_VALUE_BYTES)) {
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
    this.control.requireRunning();
    this.control.budget.reserve(delegation.parent.node_id, 'tool');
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
      runConfig: TRACING_DISABLED,
      runOptions: { maxTurns: this.resolveMaxTurns(child), signal: this.context.execution_signal },
    });
    this.control.requireRunning();
    await delegate.invoke(run_context ?? new RunContext(), JSON.stringify(args), details);
    // The SDK can turn a child's model failure into ordinary tool output.
    if (this.control.hasReachedLimit(agent_id)) {
      throw new LocalLimitExceeded();
    }
    this.control.requireRunning();
    if (output === undefined) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return output;
  }

  // The parent can recover from a child limit. Every other failure ends the attempt.
  private async failDelegation(tool_id: string, agent_id: string | undefined, error: unknown): Promise<JsonValue> {
    const limited = error instanceof MaxTurnsExceededError || error instanceof LocalLimitExceeded ||
      agent_id !== undefined && this.control.hasReachedLimit(agent_id);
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

  private validateOutput(node: PinnedNode, value: unknown): JsonValue {
    // The size check protects the schema validator, so it runs first.
    if (!JsonData.isBounded(value, MAX_VALUE_BYTES)) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    const matches_contract = node.output_schema
      ? this.validator.validate(node.output_schema, value)
      : typeof value === 'string';
    if (!matches_contract) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return value;
  }
}
