import { OpenAIProvider } from '@openai/agents';
import type { AgentInputItem, ModelProvider } from '@openai/agents';
import OpenAI from 'openai';

import type { PinnedGraph } from '../../agent/agent.types.js';
import type { JsonValue } from '../../lib/json.types.js';
import type { ManagedToolInterface } from '../../tool/managed_tool_interface.js';
import { PermanentRuntimeError } from '../runtime_error.js';
import type { RuntimeAdapter } from '../runtime_interface.js';
import type { RuntimeExecutionContext, RuntimeRequest, RuntimeResult } from '../runtime.types.js';
import { OpenAiExecution } from './openai_execution.js';
import { OpenAiSessionHistory } from './openai_session_history.js';

export class OpenAiRuntime implements RuntimeAdapter {
  constructor(private readonly model_provider: ModelProvider, private readonly managed_tool_provider: ManagedToolInterface) {}

  static create(api_key: string, tools: ManagedToolInterface): OpenAiRuntime {
    const client = new OpenAI({ apiKey: api_key, maxRetries: 0, logLevel: 'off' });
    return new OpenAiRuntime(new OpenAIProvider({ openAIClient: client }), tools);
  }

  async execute(request: RuntimeRequest, context: RuntimeExecutionContext): Promise<RuntimeResult> {
    this.validateGraph(request.graph, request.entry_node_id);
    const invocations = await context.recorder.readInvocationHistory();
    const attempt = new OpenAiExecution(this.model_provider, this.managed_tool_provider, request.graph, context, invocations);

    const prior = request.history && OpenAiSessionHistory.restoreConversationHistory(request.history);
    const text = this.serializeInput(request.input, prior);
    const result = await attempt.run(text, prior);
    return { final_node_id: request.entry_node_id, streamed: true, ...result };
  }

  private serializeInput(input: JsonValue, prior: AgentInputItem[] | undefined): string {
    if (typeof input === 'string') {
      return input;
    }
    // PostgreSQL JSONB can reorder object fields. Session retries need the same original text.
    return prior ? OpenAiSessionHistory.serializeInput(input) : JSON.stringify(input);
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
