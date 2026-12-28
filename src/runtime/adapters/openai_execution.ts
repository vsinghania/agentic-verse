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
import { RuntimeExecutionControl } from '../runtime_execution_control.js';
import { ExecutionBudget, LocalLimitExceeded } from '../execution_budget.js';
import type { Invocation } from '../invocation.types.js';
import { PermanentRuntimeError } from '../runtime_error.js';
import type { RuntimeExecutionContext, RuntimeResult } from '../runtime.types.js';
import { OpenAiMcpToolAdapter } from './openai_mcp_tool_adapter.js';
import { OpenAiManagedModel } from './openai_managed_model.js';
import { OpenAiSessionHistory } from './openai_session_history.js';
import { AgentRecoveryContextBuilder } from './agent_recovery_context_builder.js';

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
  parent_agent_invocation_id: string;
  child: PinnedNode;
  name: string;
}

/** Runs the pinned graph once through the SDK. The root controls the result and delegates run as its tools. */
export class OpenAiExecution {
  private readonly execution_control: RuntimeExecutionControl;
  private readonly recovery_context_builder: AgentRecoveryContextBuilder;
  private readonly mcp_tool_adapter: OpenAiMcpToolAdapter;
  private readonly validator = new Ajv({ strict: true, ownProperties: true, addUsedSchema: false });

  constructor(
    private readonly model_provider: ModelProvider,
    tools: ManagedToolInterface,
    private readonly graph: PinnedGraph,
    private readonly context: RuntimeExecutionContext,
    history: Invocation[],
  ) {
    this.execution_control = new RuntimeExecutionControl(new ExecutionBudget(graph, history), context.execution_signal);
    this.recovery_context_builder = new AgentRecoveryContextBuilder(context.attempt_number, history);
    this.mcp_tool_adapter = new OpenAiMcpToolAdapter(tools, context, this.execution_control, history);
  }

  /** Runs the root agent. A session supplies its prior dialogue and receives this turn's context to commit. */
  async run(text: string, prior?: AgentInputItem[]): Promise<AttemptResult> {
    await this.loadDefinitions();
    const root = this.requireNode('root');
    const agent_invocation_id = await this.startAgent(root, text, null, null);
    try {
      const result = await this.executeRoot(root, agent_invocation_id, text, prior);
      await this.context.recorder.recordInvocationOutcome('agent', agent_invocation_id, {
        status: 'COMPLETED',
        output: result.output,
      });
      return result;
    } catch (error) {
      return await this.failRoot(agent_invocation_id, error);
    }
  }

  private async executeRoot(
    root: PinnedNode,
    agent_invocation_id: string,
    text: string,
    prior: AgentInputItem[] | undefined,
  ): Promise<AttemptResult> {
    const agent = await this.buildAgent(root, agent_invocation_id, prior !== undefined);
    const runner = new Runner(TRACING_DISABLED);
    const current = this.recovery_context_builder.buildInput(root, text);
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
    this.execution_control.requireRunning();

    const output = this.validateOutput(root, result.finalOutput);
    // SDK output contains this execution's generated items only, including parent-visible tool results.
    const items = result.output;
    if (prior && items.length !== result.newItems.length) {
      // The SDK can omit orphaned calls from continuation output. Reject incomplete turns.
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return { output, runtime_context: prior && OpenAiSessionHistory.captureTurnContext(text, items, output) };
  }

  // Outstanding operations record their own outcomes before the root failure is persisted and classified.
  private async failRoot(agent_invocation_id: string, error: unknown): Promise<never> {
    await this.execution_control.drainActiveOperations();
    this.context.execution_signal.throwIfAborted();
    await this.context.recorder.recordInvocationOutcome('agent', agent_invocation_id, {
      status: 'FAILED',
      output: null,
      error: 'agent_failed',
    });
    // An earlier fatal failure explains this one better than the SDK's own error.
    this.execution_control.requireRunning();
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
        this.claimName(names, await this.mcp_tool_adapter.loadTool(permission.tool_id));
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

  private async startAgent(
    node: PinnedNode,
    input: string,
    parent_agent_invocation_id: string | null,
    origin_tool_invocation_id: string | null,
  ): Promise<string> {
    this.execution_control.requireRunning();
    this.execution_control.execution_budget.reserve(node.node_id, 'agent');
    const agent_invocation_id = Id.generate();
    await this.context.recorder.recordInvocationStart(agent_invocation_id, {
      kind: 'agent',
      node_id: node.node_id,
      agent_id: node.agent_id,
      agent_version_id: node.agent_version_id,
      parent_id: parent_agent_invocation_id,
      origin_tool_id: origin_tool_invocation_id,
      input,
    });
    return agent_invocation_id;
  }

  private async buildAgent(
    node: PinnedNode,
    agent_invocation_id: string,
    session = false,
  ): Promise<Agent<unknown, AgentOutput>> {
    const tools = this.createTools(node, agent_invocation_id);
    const provider_model = await this.model_provider.getModel(node.runtime.model);
    return new Agent<unknown, AgentOutput>({
      name: node.node_id.replaceAll('/', '_'),
      instructions: this.recovery_context_builder.buildInstructions(node),
      model: new OpenAiManagedModel(
        provider_model,
        node,
        agent_invocation_id,
        this.context,
        this.execution_control,
      ),
      modelSettings: this.createModelSettings(node, session),
      outputType: this.createOutputType(node),
      tools,
    });
  }

  private createTools(node: PinnedNode, agent_invocation_id: string): Tool[] {
    const tools: Tool[] = [];
    for (const permission of node.tools) {
      tools.push(this.mcp_tool_adapter.createTool(node, agent_invocation_id, permission.tool_id));
    }
    for (const edge of this.delegationsFrom(node)) {
      tools.push(this.createDelegateTool(node, agent_invocation_id, edge));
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

  private createDelegateTool(node: PinnedNode, parent_agent_invocation_id: string, edge: Edge): Tool {
    const child = this.requireNode(edge.to_node_id);
    return tool({
      name: edge.placement,
      description: edge.description ?? `Delegate a specific task to ${edge.placement}.`,
      parameters: delegation_input,
      errorFunction: null,
      execute: async (args, run_context, details) => this.execution_control.trackToolOperation(() =>
        this.executeDelegation({ parent: node, parent_agent_invocation_id, child, name: edge.placement }, args, run_context, details)),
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
    const tool_invocation_id = await this.startDelegation(delegation, args, details?.toolCall?.callId ?? null);
    let agent_invocation_id: string | undefined;
    let output: JsonValue;
    try {
      agent_invocation_id = await this.startAgent(
        delegation.child,
        args.input,
        delegation.parent_agent_invocation_id,
        tool_invocation_id,
      );
      output = await this.runDelegate(delegation, agent_invocation_id, args, run_context, details);
    } catch (error) {
      return this.failDelegation(tool_invocation_id, agent_invocation_id, error);
    }
    await this.context.recorder.recordInvocationOutcome('agent', agent_invocation_id, { status: 'COMPLETED', output });
    await this.context.recorder.recordInvocationOutcome('tool', tool_invocation_id, { status: 'COMPLETED', output });
    return output;
  }

  private async startDelegation(delegation: Delegation, args: DelegationInput, call_id: string | null) {
    this.execution_control.requireRunning();
    this.execution_control.execution_budget.reserve(delegation.parent.node_id, 'tool');
    const tool_invocation_id = Id.generate();
    await this.context.recorder.recordInvocationStart(tool_invocation_id, {
      kind: 'tool',
      name: delegation.name,
      node_id: delegation.parent.node_id,
      parent_id: delegation.parent_agent_invocation_id,
      input: args,
      call_id,
      tool_id: null,
      server_id: null,
      retry_safety: 'unknown',
      operation_id: null,
      retry_of: null,
      binding_hash: null,
    });
    return tool_invocation_id;
  }

  private async runDelegate(
    delegation: Delegation,
    agent_invocation_id: string,
    args: DelegationInput,
    run_context: RunContext | undefined,
    details: ToolCallDetails,
  ): Promise<JsonValue> {
    const child = delegation.child;
    let output: JsonValue | undefined;
    const agent = await this.buildAgent(child, agent_invocation_id);
    const delegate = agent.asTool({
      toolName: delegation.name,
      customOutputExtractor: (result) => {
        output = this.validateOutput(child, result.finalOutput);
        return typeof output === 'string' ? output : JSON.stringify(output);
      },
      inputBuilder: () => this.recovery_context_builder.buildInput(child, args.input),
      runConfig: TRACING_DISABLED,
      runOptions: { maxTurns: this.resolveMaxTurns(child), signal: this.context.execution_signal },
    });
    this.execution_control.requireRunning();
    await delegate.invoke(run_context ?? new RunContext(), JSON.stringify(args), details);
    // The SDK can turn a child's model failure into ordinary tool output.
    if (this.execution_control.hasReachedLimit(agent_invocation_id)) {
      throw new LocalLimitExceeded();
    }
    this.execution_control.requireRunning();
    if (output === undefined) {
      throw new PermanentRuntimeError('invalid_runtime_result');
    }
    return output;
  }

  // The parent can recover from a child limit. Every other failure ends the attempt.
  private async failDelegation(
    tool_invocation_id: string,
    agent_invocation_id: string | undefined,
    error: unknown,
  ): Promise<JsonValue> {
    const limited = error instanceof MaxTurnsExceededError || error instanceof LocalLimitExceeded ||
      agent_invocation_id !== undefined && this.execution_control.hasReachedLimit(agent_invocation_id);
    const code = limited ? 'delegation_limit_exceeded' : 'delegation_failed';
    const failed = { status: 'FAILED' as const, output: { error: code }, error: code };
    if (agent_invocation_id) {
      await this.context.recorder.recordInvocationOutcome('agent', agent_invocation_id, failed);
    }
    await this.context.recorder.recordInvocationOutcome('tool', tool_invocation_id, failed);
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
